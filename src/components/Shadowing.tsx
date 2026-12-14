// 跟读模式. The player stops after each sentence (sentence-sized pieces of the subtitle lines, src/lib/pieces.ts) and
// waits for the listener to say it back:
//  - 跟读打分 (default when a local speech model is installed): the microphone is heard by that model
//    (src-tauri/src/shadow.rs) about once a second while they speak, the words they got light up, and the learner
//    can repeat the same sentence as many times as needed before continuing manually.
//  - 定时停顿: pauses after each sentence for a configurable duration (or smart sentence-length-based duration).
import { useEffect, useMemo, useRef, useState } from "react";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { listen } from "@tauri-apps/api/event";
import { Check, Clock, Loader2, Mic, MicOff, RotateCcw, SkipForward, Volume2 } from "lucide-react";
import { api, errorText, type Segment, type ShadowStatus } from "../lib/api";
import { timedPieces } from "../lib/pieces";
import {
  SHADOW_PAUSE_MAX,
  SHADOW_PAUSE_MIN,
  SHADOW_PAUSE_PRESETS,
  computeSessionDisplay,
  computeShadowWaitMs,
  normalizeShadowPauseSec,
  passesShadow,
  shadowWordStats,
} from "../lib/shadowing";
import { useStore } from "../store";
import { t, useLang } from "../lib/i18n";
import { compare } from "./Learn";
import { Seg } from "./ReadingSettings";
import { Tooltip } from "./Tooltip";
import { Popover } from "./Popover";
import { rightSound } from "../lib/sfx";

interface Piece { start: number; end: number; text: string }
type Phase = "playing" | "listening" | "passed" | "missed" | "waiting";
type FallbackKind = "no-model" | "mic-error" | "hear-error";

interface Shadow {
  phase: Phase;
  piece: Piece | null;
  words: { word: string; ok: boolean }[] | null;
  level: number;
  tries: number;
  bestScore: number | null;
  lastScore: number | null;
  /** Why scoring is off this time (no model, no microphone, recognition error); manual pause is used instead. */
  fallbackKind: FallbackKind | null;
  fallback: string | null;
  /** The microphone gives only silence: most likely access is turned off in the system settings. */
  silent: boolean;
  backendKind: "local" | "cloud" | null;
  backendName: string | null;
  hearing: boolean;
  said: number;
  scoreSum: number;
  /** Timed pause countdown: total ms and end timestamp. */
  waitTotal: number;
  waitUntil: number;
}
const initial: Shadow = {
  phase: "playing",
  piece: null,
  words: null,
  level: 0,
  tries: 0,
  bestScore: null,
  lastScore: null,
  fallbackKind: null,
  fallback: null,
  silent: false,
  backendKind: null,
  backendName: null,
  hearing: false,
  said: 0,
  scoreSum: 0,
  waitTotal: 0,
  waitUntil: 0,
};
export const useShadow = create<Shadow>(() => initial);

/** Louder than this counts as speaking. */
const VOICE = 0.05;
/** Speech is over after this much quiet. */
const QUIET_MS = 1200;
/** The speaker's last syllable is still in the room for a moment after the pause. */
const DEAF_MS = 350;

function piecesOf(segments: Segment[]): Piece[] {
  const cjk = (s: string) => /[一-鿿]/.test(s);
  return segments.flatMap((s) => timedPieces(s.text, cjk(s.text), s.start, s.end));
}

export function useShadowing(on: boolean, epId: string, segments: Segment[], language: string) {
  const score = useStore((s) => s.settings.shadowScore !== false);
  const model = useStore((s) => s.settings.asrModel);
  const asrEngine = useStore((s) => s.settings.asrEngine);
  const settingsOpen = useStore((s) => s.settingsOpen);
  const pieces = useMemo(() => piecesOf(segments), [segments]);
  const [modelRev, setModelRev] = useState(0);
  const wasSettingsOpen = useRef(settingsOpen);

  useEffect(() => {
    const justClosed = wasSettingsOpen.current && !settingsOpen;
    wasSettingsOpen.current = settingsOpen;
    const fk = useShadow.getState().fallbackKind;
    if (justClosed && on && score && (fk === "no-model" || fk === "hear-error")) {
      setModelRev((n) => n + 1);
    }
  }, [settingsOpen, on, score]);

  useEffect(() => {
    if (!on) return;
    let alive = true;
    let resume: number | undefined;
    let retryArm: number | undefined;
    let lastEnd = -1;
    let replayingEnd: number | null = null;
    let scoring = false;
    let backendKind: "local" | "cloud" = "local";
    // Listening state, reset at each turn.
    let turnAt = 0, lastVoice = 0, spoke = false, inflight: Promise<void> | null = null, lastHeard = 0, tick: number | undefined, quietSince = 0, loudest = 0;
    useShadow.setState({ ...initial });

    const play = () => { const st = useStore.getState(); if (st.current?.id === epId && !st.playing) st.player?.play(); };
    const heard = (text: string) => { const p = useShadow.getState().piece; return p ? compare(p.text, text) : []; };

    const stopListening = () => { window.clearInterval(tick); tick = undefined; window.clearTimeout(retryArm); retryArm = undefined; };
    const clearTimers = () => { window.clearTimeout(resume); resume = undefined; stopListening(); };

    const commitCurrent = () => {
      const { bestScore } = useShadow.getState();
      if (bestScore === null) return;
      useShadow.setState((s) => ({
        said: s.said + 1,
        scoreSum: s.scoreSum + bestScore,
        bestScore: null,
        lastScore: null,
      }));
    };

    const next = () => {
      clearTimers();
      commitCurrent();
      useShadow.setState({ phase: "playing", words: null, tries: 0, bestScore: null, lastScore: null, waitTotal: 0, waitUntil: 0, hearing: false });
      play();
    };

    const armNow = () => {
      if (!alive) return;
      const ph = useShadow.getState().phase;
      if (ph !== "passed" && ph !== "missed") return;
      void api.shadowClear();
      turnAt = Date.now();
      spoke = false;
      window.clearInterval(tick);
      tick = window.setInterval(onAfterScoredTick, 200);
    };

    const armRetry = (delayMs: number) => {
      window.clearTimeout(retryArm);
      window.clearInterval(tick);
      tick = undefined;
      if (delayMs > 0) retryArm = window.setTimeout(armNow, delayMs);
      else armNow();
    };

    const newTurn = () => {
      clearTimers();
      void api.shadowClear();
      turnAt = Date.now(); spoke = false; lastHeard = 0; quietSince = Date.now();
      useShadow.setState({ phase: "listening", words: null, waitTotal: 0, waitUntil: 0, hearing: false });
      tick = window.setInterval(onTick, 200);
    };

    const scheduleTimedWait = (piece: Piece, pauseSec?: number) => {
      window.clearTimeout(resume);
      const ms = computeShadowWaitMs(piece.end - piece.start, pauseSec);
      useShadow.setState({ phase: "waiting", waitTotal: ms, waitUntil: Date.now() + ms });
      resume = window.setTimeout(() => {
        if (alive && useShadow.getState().phase === "waiting") next();
      }, ms);
    };

    const hear = (final: boolean) => {
      if (final) useShadow.setState({ hearing: true });
      const run = api.shadowHear(model, language).then((text) => {
        if (!alive || useShadow.getState().phase !== "listening") {
          if (alive && final) useShadow.setState({ hearing: false });
          return;
        }
        const words = heard(text);
        if (!final) { if (text) useShadow.setState({ words }); return; }
        stopListening();
        const stats = shadowWordStats(words);
        const ok = passesShadow(words);
        useShadow.setState((s) => ({
          phase: ok ? "passed" : "missed",
          words,
          hearing: false,
          tries: s.tries + 1,
          lastScore: stats.ratio,
          bestScore: s.bestScore == null ? stats.ratio : Math.max(s.bestScore, stats.ratio),
        }));
        if (ok) {
          rightSound();
          // Wait briefly for the chime to fade before clearing buffer and re-arming mic for optional retries.
          armRetry(450);
        } else {
          armRetry(0);
        }
      }).catch((e) => {
        if (!alive) return;
        clearTimers();
        useShadow.setState({ phase: "waiting", hearing: false, fallbackKind: "hear-error", fallback: errorText(e), waitTotal: 0, waitUntil: 0 });
      });
      inflight = run.finally(() => { inflight = null; });
    };

    function onTick() {
      if (useShadow.getState().phase !== "listening") return;
      const now = Date.now();
      if (!spoke) return;
      // Partial results while speaking, one at a time (local models only; cloud ASR scores once after quiet).
      if (backendKind === "local" && !inflight && now - lastHeard > 1000 && now - lastVoice < QUIET_MS) { lastHeard = now; hear(false); }
      if (now - lastVoice >= QUIET_MS) {
        stopListening();
        const finish = () => { if (alive && useShadow.getState().phase === "listening") hear(true); };
        if (inflight) void inflight.then(finish); else finish();
      }
    }

    // After a scored attempt (passed or missed), speaking again immediately starts another practice try.
    function onAfterScoredTick() {
      const ph = useShadow.getState().phase;
      if (ph !== "passed" && ph !== "missed") { window.clearInterval(tick); tick = undefined; return; }
      if (spoke) {
        useShadow.setState({ phase: "listening", words: null });
        turnAt = Date.now() - DEAF_MS;
        lastHeard = 0;
        quietSince = Date.now();
        window.clearInterval(tick);
        tick = window.setInterval(onTick, 200);
      }
    }

    const un = listen<number>("shadow-level", (e) => {
      const lv = e.payload;
      const now = Date.now();
      if (now - turnAt < DEAF_MS) return;
      useShadow.setState({ level: lv });
      loudest = Math.max(loudest, lv);
      if (lv > VOICE) { lastVoice = now; spoke = true; }
      // Ten seconds of exactly nothing, not even room noise: the system isn't letting us hear.
      const phase = useShadow.getState().phase;
      if ((phase === "listening" || phase === "missed" || phase === "passed") && loudest === 0 && now - quietSince > 10000 && !useShadow.getState().silent) {
        useShadow.setState({ silent: true });
      }
    });

    const start = async () => {
      if (!score) return;
      let st: ShadowStatus;
      try {
        st = await api.shadowStatus(model);
      } catch {
        const ok = await api.shadowReady(model).catch(() => false);
        st = { kind: ok ? "local" : "none", id: null, name: null };
      }
      if (!alive) return;
      if (st.kind === "none") {
        useShadow.setState({ fallbackKind: "no-model", fallback: null, backendKind: null, backendName: null });
        return;
      }
      backendKind = st.kind;
      try {
        await api.shadowStart();
        if (!alive) { void api.shadowStop(); return; }
        scoring = true;
        useShadow.setState({ fallbackKind: null, fallback: null, backendKind: st.kind, backendName: st.name ?? null });
      } catch (e) {
        if (!alive) return;
        useShadow.setState({ fallbackKind: "mic-error", fallback: t("麦克风打不开：{error}", { error: errorText(e) }) });
      }
    };
    void start();

    const unsub = useStore.subscribe((s, prev) => {
      if (s.current?.id !== epId) return;
      // Played on by hand (space bar, the play button): the turn is over.
      if (s.playing && !prev.playing) {
        const ph = useShadow.getState().phase;
        if (ph !== "playing") {
          clearTimers();
          commitCurrent();
          useShadow.setState({ phase: "playing", words: null, tries: 0, bestScore: null, lastScore: null, waitTotal: 0, waitUntil: 0, hearing: false });
        }
      }
      if (!s.playing || s.time === prev.time) return;
      // The sentence that just finished: playback crossed its end since the last update.
      const p = pieces.find((x) => prev.time < x.end && s.time >= x.end && s.time - x.end < 1.5);
      if (!p || p.end === lastEnd) return;
      lastEnd = p.end;
      if (s.player?.pause) s.player.pause();
      else s.player?.toggle();

      const sameReplay = replayingEnd !== null && replayingEnd === p.end;
      replayingEnd = null;
      if (!sameReplay) commitCurrent();

      useShadow.setState({
        piece: p,
        words: null,
        ...(sameReplay ? {} : { tries: 0, bestScore: null, lastScore: null }),
      });

      if (score) {
        if (scoring && !useShadow.getState().fallbackKind) {
          newTurn();
          return;
        }
        // Scoring mode selected without a ready model/mic: wait manually without an automatic countdown.
        useShadow.setState({ phase: "waiting", waitTotal: 0, waitUntil: 0 });
        return;
      }

      scheduleTimedWait(p, useStore.getState().settings.shadowPauseSec);
    });

    // The buttons in the bar.
    controls = {
      again: () => { clearTimers(); newTurn(); },
      replay: () => {
        const p = useShadow.getState().piece;
        clearTimers();
        if (!p) return;
        replayingEnd = p.end;
        lastEnd = -1;
        useShadow.setState({ phase: "playing", words: null, waitTotal: 0, waitUntil: 0, hearing: false });
        const st = useStore.getState();
        st.player?.seek(p.start);
        play();
      },
      skip: () => { next(); },
      retime: (pauseSec: number) => {
        if (score) return;
        const st = useShadow.getState();
        if (st.phase === "waiting" && st.piece) scheduleTimedWait(st.piece, pauseSec);
      },
    };

    return () => {
      alive = false;
      controls = null;
      unsub(); clearTimers();
      void un.then((f) => f());
      if (scoring) void api.shadowStop();
      useShadow.setState({ ...initial });
    };
  }, [on, epId, pieces, score, model, asrEngine, language, modelRev]);
}

let controls: { again: () => void; replay: () => void; skip: () => void; retime: (pauseSec: number) => void } | null = null;

/** Reusable preset chips + custom seconds stepper (2–60s, or 0 for smart) for timed shadowing pauses. */
export function ShadowPausePicker({ value, onChange, compact = false }: { value: number; onChange: (sec: number) => void; compact?: boolean }) {
  const normalized = normalizeShadowPauseSec(value);
  const [draft, setDraft] = useState(() => (normalized > 0 ? String(normalized) : ""));

  useEffect(() => {
    setDraft(normalized > 0 ? String(normalized) : "");
  }, [normalized]);

  const commitDraft = () => {
    const raw = draft.trim();
    if (!raw) {
      onChange(0);
      setDraft("");
      return;
    }
    const num = Number(raw);
    if (!Number.isFinite(num) || num <= 0) {
      setDraft(normalized > 0 ? String(normalized) : "");
      return;
    }
    const next = normalizeShadowPauseSec(num);
    onChange(next);
    setDraft(String(next));
  };

  const step = (delta: number) => {
    const base = normalized > 0 ? normalized : 8;
    onChange(normalizeShadowPauseSec(base + delta));
  };

  return (
    <div className={`shadow-pause-picker ${compact ? "compact" : ""}`}>
      <div className="shadow-pause-presets" role="group" aria-label={t("停顿时长预设")}>
        {SHADOW_PAUSE_PRESETS.map((preset) => (
          <button
            key={preset}
            type="button"
            className={`chip sm ${normalized === preset ? "on" : ""}`}
            onClick={() => onChange(preset)}
          >
            {preset === 0 ? t("智能") : `${preset}s`}
          </button>
        ))}
      </div>
      <div className="shadow-stepper">
        <button
          type="button"
          className="btn ghost sm"
          aria-label={t("减少停顿秒数")}
          disabled={normalized > 0 && normalized <= SHADOW_PAUSE_MIN}
          onClick={() => step(-1)}
        >
          −
        </button>
        <label className="shadow-stepper-field">
          <input
            type="number"
            min={SHADOW_PAUSE_MIN}
            max={SHADOW_PAUSE_MAX}
            step={1}
            inputMode="numeric"
            aria-label={t("自定义停顿秒数")}
            placeholder={t("智能")}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commitDraft}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                commitDraft();
                (e.currentTarget as HTMLInputElement).blur();
              }
            }}
          />
          <span className="muted small">s</span>
        </label>
        <button
          type="button"
          className="btn ghost sm"
          aria-label={t("增加停顿秒数")}
          disabled={normalized >= SHADOW_PAUSE_MAX}
          onClick={() => step(1)}
        >
          +
        </button>
      </div>
    </div>
  );
}

/** Inline popover in ShadowBar for tuning timed pause seconds without leaving the player. */
function ShadowPauseControl({ value, onChange }: { value: number; onChange: (sec: number) => void }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  const normalized = normalizeShadowPauseSec(value);
  return (
    <div className="shadow-pause-wrap" ref={box}>
      <Tooltip label={t("设置定时停顿时长")} disabled={open}>
        <button
          type="button"
          className="btn ghost sm shadow-pause-btn"
          aria-expanded={open}
          aria-label={t("设置定时停顿时长")}
          onClick={() => setOpen((v) => !v)}
        >
          <Clock size={12} />
          <span className="num">{normalized > 0 ? `${normalized}s` : t("智能")}</span>
        </button>
      </Tooltip>
      <Popover
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={box}
        align="right"
        side="bottom"
        className="pop-card shadow-pause-pop"
        role="dialog"
        ariaLabel={t("定时停顿时长")}
      >
        <p className="shadow-pause-pop-title">{t("定时停顿时长")}</p>
        <ShadowPausePicker value={normalized} onChange={onChange} compact />
        <p className="muted small shadow-pause-pop-note">{t("智能按原句时长留出约 1.8 倍开口时间（最少 5 秒）；也可固定 2–60 秒。")}</p>
      </Popover>
    </div>
  );
}

export function ShadowBar({ onExit }: { onExit: () => void }) {
  useLang((s) => s.lang);
  const { phase, piece, words, level, tries, bestScore, lastScore, fallbackKind, fallback, silent, hearing, said, scoreSum, waitTotal, waitUntil } = useShadow();
  const { score, pauseSecRaw, save } = useStore(useShallow((s) => ({
    score: s.settings.shadowScore !== false,
    pauseSecRaw: s.settings.shadowPauseSec,
    save: s.saveSettings,
  })));
  const pauseSec = normalizeShadowPauseSec(pauseSecRaw);
  const scoring = score && !fallbackKind;
  const timedCountdown = !score && phase === "waiting" && waitTotal > 0;
  const manualScoreWait = score && !scoring && phase === "waiting";
  const [waitLeft, setWaitLeft] = useState(0);

  useEffect(() => {
    if (!timedCountdown || !waitUntil) { setWaitLeft(0); return; }
    const update = () => setWaitLeft(Math.max(0, waitUntil - Date.now()));
    update();
    const id = window.setInterval(update, 100);
    return () => window.clearInterval(id);
  }, [timedCountdown, waitUntil]);

  const waitPct = waitTotal > 0 ? Math.min(100, Math.max(0, (waitLeft / waitTotal) * 100)) : 0;
  const stats = words ? shadowWordStats(words) : null;
  const session = computeSessionDisplay(said, scoreSum, bestScore);

  const status =
    !score ? (
      timedCountdown
        ? t("轮到你了，跟着说一遍（{s}s 后继续）", { s: Math.max(1, Math.ceil(waitLeft / 1000)) })
        : t("跟读模式：每句说完会停一下，跟着说一遍")
    )
    : !scoring ? (
      manualScoreWait ? t("轮到你了，跟着说一遍") : t("听原声，说完会停下来等你跟读")
    )
    : phase === "listening" ? (hearing ? t("正在识别打分…") : t("轮到你了，跟着说这一句"))
    : phase === "passed" ? t("说得好 · {p}%", { p: stats?.pct ?? Math.round((lastScore ?? 1) * 100) })
    : phase === "missed" ? (
      stats
        ? t("说中 {got}/{total} 词 · {p}%", { got: stats.got, total: stats.total, p: stats.pct })
        : t("还差一点，再说一遍")
    )
    : t("听原声，说完会停下来等你跟读");

  return (
    <div className={`shadow-bar ${scoring ? "scoring" : ""}`}>
      <div className="shadow-head">
        {scoring && hearing ? <Loader2 size={13} className="spin" /> : phase === "passed" ? <Check size={13} /> : silent ? <MicOff size={13} /> : <Mic size={13} />}
        <span className="shadow-status">{status}</span>
        {scoring && phase === "listening" && !hearing && <span className="shadow-level" aria-hidden><span style={{ transform: `scaleX(${Math.min(1, level * 4)})` }} /></span>}
        {scoring && session.count > 0 && (
          <Tooltip label={t("这次跟读的句数和平均说中的单词比例")}>
            <span className="shadow-score num">{t("{n} 句 · {p}%", { n: session.count, p: session.avgPct })}</span>
          </Tooltip>
        )}
        {!score && (
          <ShadowPauseControl
            value={pauseSec}
            onChange={(v) => {
              void save({ shadowPauseSec: v });
              controls?.retime(v);
            }}
          />
        )}
        <Seg value={score ? "score" : "timed"} options={[["score", t("打分")], ["timed", t("定时")]]} onChange={(v) => void save({ shadowScore: v === "score" })} />
        <button className="btn ghost sm" onClick={onExit}>{t("退出")}</button>
      </div>

      {scoring && piece && phase !== "playing" && (
        <>
          <p className="shadow-line">
            {(words ?? compare(piece.text, "")).map((w, i) => (
              <span key={i} className={w.ok ? "ok" : phase === "missed" || (phase === "passed" && words) ? "miss" : ""}>{w.word} </span>
            ))}
          </p>
          {(phase === "passed" || phase === "missed") && (
            <p className="shadow-hint">
              {tries > 1
                ? t("第 {n} 次练习 · 再开口就能重录，满意后点「下一句」", { n: tries })
                : t("再开口就能重录，满意后点「下一句」或按空格继续")}
            </p>
          )}
          <div className="shadow-actions">
            {(phase === "passed" || phase === "missed") && (
              <button className="btn ghost sm" onClick={() => controls?.again()}><RotateCcw size={13} /> {t("再说一遍")}</button>
            )}
            <button className="btn ghost sm" onClick={() => controls?.replay()}><Volume2 size={13} /> {t("重听原句")}</button>
            <button className={phase === "passed" ? "btn primary sm" : "btn ghost sm"} onClick={() => controls?.skip()}>
              <SkipForward size={13} /> {phase === "listening" ? t("跳过") : t("下一句")}
            </button>
          </div>
        </>
      )}

      {timedCountdown && piece && (
        <>
          <p className="shadow-line">{piece.text}</p>
          <div className="shadow-wait-bar" aria-hidden><span style={{ width: `${waitPct}%` }} /></div>
          <div className="shadow-actions">
            <button className="btn ghost sm" onClick={() => controls?.replay()}><Volume2 size={13} /> {t("重听原句")}</button>
            <button className="btn ghost sm" onClick={() => controls?.skip()}><SkipForward size={13} /> {t("下一句")}</button>
          </div>
        </>
      )}

      {manualScoreWait && piece && (
        <>
          <p className="shadow-line">{piece.text}</p>
          <div className="shadow-actions">
            <button className="btn ghost sm" onClick={() => controls?.replay()}><Volume2 size={13} /> {t("重听原句")}</button>
            <button className="btn primary sm" onClick={() => controls?.skip()}><SkipForward size={13} /> {t("下一句")}</button>
          </div>
        </>
      )}

      {silent && (
        <p className="shadow-note">
          {t("麦克风没有声音。可能是系统没允许 SubCast 使用麦克风。")}{" "}
          <button className="link-btn" onClick={() => void api.openMicSettings()}>{t("打开系统设置")}</button>
        </p>
      )}
      {score && fallbackKind === "no-model" && (
        <p className="shadow-note">
          {t("还没有可用的语音识别模型，先手动停顿等你跟读。下载本机模型或配置 DeepSeek 等云端 API Key 后即可自动打分。")}{" "}
          <button type="button" className="link-btn" onClick={() => useStore.getState().openSettings("asr")}>{t("前往 设置 › 语音识别")}</button>
        </p>
      )}
      {score && fallbackKind === "mic-error" && fallback && (
        <p className="shadow-note">
          {fallback}{" "}
          <button type="button" className="link-btn" onClick={() => void api.openMicSettings()}>{t("打开系统设置")}</button>
        </p>
      )}
      {score && fallbackKind === "hear-error" && fallback && <p className="shadow-note">{fallback}</p>}
    </div>
  );
}
