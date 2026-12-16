/**
 * [INPUT]: localStorage only (no app commands), so it ships as a hot update
 * [OUTPUT]: plog (start / wantPlay / route / step / sound / error / fail), asrLog, playbackReport
 * [POS]: the playback health log. Players.tsx and jobs.ts write to it; NetworkCheck.tsx copies the report.
 *        It records which path played each episode, how many fallbacks it took, the time to first sound or
 *        first subtitle line, and the error codes. Reading code can't say which path fails for listeners;
 *        this can.
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */

// ---- shape ----------------------------------------------------------------------------------------

/** One play of one episode, or one transcription. */
export interface PlaySession {
  kind: "audio" | "video" | "asr";
  id: string;
  title?: string;
  at: number;
  /** Paths tried, in order: direct, proxy, local, embed, native-hls, proxy-hls, mp4; plus stall / refresh. */
  steps: string[];
  /** Path that produced sound (or, for asr, the engine). */
  won?: string;
  /** Play pressed → first sound; for asr, job start → first subtitle line. */
  firstMs?: number;
  /** For asr: job start → done. */
  doneMs?: number;
  errors: string[];
  failed?: string;
}

const KEY = "subcast.playbackLog";
const MAX = 120;
const MAX_STEPS = 24;

// ---- storage (per viewer, best effort: a private window just keeps nothing) ------------------------

let cache: PlaySession[] | null = null;
function all(): PlaySession[] {
  if (cache) return cache;
  try { cache = JSON.parse(localStorage.getItem(KEY) ?? "[]"); } catch { cache = []; }
  if (!Array.isArray(cache)) cache = [];
  return cache;
}
let saveTimer: number | undefined;
function save() {
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    try { localStorage.setItem(KEY, JSON.stringify(all().slice(-MAX))); } catch { /* not kept, that's all */ }
  }, 500);
}

// ---- live sessions ---------------------------------------------------------------------------------

/** The open session per kind: one audio, one video, and one per transcribed episode. */
const open = new Map<string, OpenSession>();
const slot = (kind: PlaySession["kind"], id: string) => (kind === "asr" ? `asr:${id}` : kind);

type OpenSession = PlaySession & { playAt?: number };
function begin(kind: PlaySession["kind"], id: string, title?: string): OpenSession {
  const s: OpenSession = { kind, id, title, at: Date.now(), steps: [], errors: [] };
  open.set(slot(kind, id), s);
  const list = all();
  list.push(s);
  if (list.length > MAX) list.splice(0, list.length - MAX);
  save();
  return s;
}
/** The open session for this episode. A child player can report before its parent opened the session (child
 *  effects run first), so a report for an episode without one opens it. */
function live(kind: "audio" | "video", id: string) {
  const s = open.get(kind);
  return s && s.id === id ? s : begin(kind, id);
}
function push(s: { steps: string[] }, step: string) {
  if (s.steps[s.steps.length - 1] === step) return;
  if (s.steps.length < MAX_STEPS) s.steps.push(step);
}

export const plog = {
  /** A new episode in the player. The same episode again keeps its session. */
  start(kind: "audio" | "video", id: string, title?: string) {
    const s = open.get(kind);
    if (s && s.id === id) { s.title ??= title; return; }
    begin(kind, id, title);
  },
  /** Play was asked for: the clock for time-to-first-sound starts here (first time only). */
  wantPlay() {
    for (const k of ["audio", "video"] as const) {
      const s = open.get(k);
      if (s && s.won == null && s.playAt == null) s.playAt = performance.now();
    }
  },
  /** The address the element now loads from. */
  route(kind: "audio" | "video", id: string, route: string) {
    const s = live(kind, id);
    if (s) { push(s, route); save(); }
  },
  /** A recovery step that is not a new address: stall, refresh, wake. */
  step(kind: "audio" | "video", id: string, step: string) {
    const s = live(kind, id);
    if (s) { push(s, step); save(); }
  },
  /** First sound (or picture) of this session. */
  sound(kind: "audio" | "video", id: string) {
    const s = live(kind, id);
    if (!s || s.won != null) return;
    s.won = s.steps.filter((x) => x !== "stall" && x !== "refresh" && x !== "wake").pop() ?? "?";
    if (s.playAt != null) s.firstMs = Math.round(performance.now() - s.playAt);
    save();
  },
  error(kind: "audio" | "video", id: string, what: string) {
    const s = live(kind, id);
    if (s && s.errors.length < MAX_STEPS) { s.errors.push(what); save(); }
  },
  /** Nothing could play it. */
  fail(kind: "audio" | "video", id: string, why: string) {
    const s = live(kind, id);
    if (s) { s.failed = why; save(); }
  },
};

/** Where an audio address points, as a path name. */
export function audioRoute(src: string): string {
  if (src.startsWith("http://127.0.0.1:") && src.includes("/a?u=")) return "proxy";
  if (src.startsWith("asset:") || src.startsWith("http://asset.localhost") || src.startsWith("tauri:")) return "local";
  if (src.startsWith("http://")) return "direct-http";
  return "direct";
}

// ---- transcription -----------------------------------------------------------------------------------

const asrStart = new Map<string, number>();
export const asrLog = {
  start(id: string, title?: string) {
    begin("asr", id, title);
    asrStart.set(id, performance.now());
  },
  /** A live subtitle line arrived (first one counts). */
  line(id: string) {
    const s = open.get(slot("asr", id)), t0 = asrStart.get(id);
    if (!s || s.firstMs != null || t0 == null) return;
    s.firstMs = Math.round(performance.now() - t0);
    save();
  },
  done(id: string, engine?: string) {
    const s = open.get(slot("asr", id)), t0 = asrStart.get(id);
    if (!s) return;
    if (t0 != null) s.doneMs = Math.round(performance.now() - t0);
    s.won = engine ?? s.won ?? "done";
    open.delete(slot("asr", id));
    save();
  },
  fail(id: string, why: string) {
    const s = open.get(slot("asr", id));
    if (!s) return;
    s.failed = why.slice(0, 200);
    open.delete(slot("asr", id));
    save();
  },
};

// ---- report ------------------------------------------------------------------------------------------

const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

/** Plain-text summary plus the raw sessions, to paste into feedback. */
export function playbackReport(): { text: string; count: number } {
  const list = all();
  const lines: string[] = [];
  for (const kind of ["audio", "video", "asr"] as const) {
    const xs = list.filter((s) => s.kind === kind);
    if (!xs.length) continue;
    const played = xs.filter((s) => s.won != null);
    const failed = xs.filter((s) => s.failed);
    const fell = played.filter((s) => s.steps.length > 1);
    const ms = median(played.map((s) => s.firstMs).filter((x): x is number => x != null));
    const wins = new Map<string, number>();
    for (const s of played) wins.set(s.won!, (wins.get(s.won!) ?? 0) + 1);
    lines.push(`${kind}: ${xs.length} sessions · ok ${played.length} · failed ${failed.length} · fell back ${fell.length}`
      + (ms != null ? ` · median first ${kind === "asr" ? "line" : "sound"} ${ms} ms` : "")
      + ` · by path ${[...wins].map(([k, v]) => `${k}=${v}`).join(", ")}`);
  }
  const raw = list.slice(-40).map((s) =>
    `${new Date(s.at).toISOString()} ${s.kind} ${s.id} [${s.steps.join(" → ")}]`
    + (s.won ? ` won=${s.won}` : "") + (s.firstMs != null ? ` first=${s.firstMs}ms` : "") + (s.doneMs != null ? ` done=${s.doneMs}ms` : "")
    + (s.errors.length ? ` errors=${s.errors.join(",")}` : "") + (s.failed ? ` FAILED: ${s.failed}` : ""));
  return { text: [...lines, "", ...raw].join("\n"), count: list.length };
}
