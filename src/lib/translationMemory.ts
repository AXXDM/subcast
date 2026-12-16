/**
 * [INPUT]: depends on a TmBackend (load/save/lang) that jobs.ts wires to api.getBlob/setBlob and i18n.targetZh;
 *          depends on the Segment type from ./api (type only, so node runs this file without the app).
 * [OUTPUT]: exports normalizeSource, sourceKey, configureMemory, lookup, put, fillFromMemory, importItems, flush,
 *           putMany, clearRefinedMemory and the TmEntry/TmMeta/TmBackend types.
 * [POS]: the translation memory of src/lib. Line translations live twice: items[] by segment index (blob "zh",
 *        read by the UI) and here by normalized source text, so a re-segmented, polished or streamed transcript
 *        reuses every line whose text it has seen. jobs.ts writes whole-episode lines (q "fast"); liveTranslate.ts
 *        writes lines it translated while the episode was being transcribed (finished lines only, never streamed
 *        halves); refineJob.ts writes refined lines (q "refined", v PROMPT_VERSION) and reads them back to resume.
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */
import type { Segment } from "./api";

// ---- types -------------------------------------------------------------------------------------------------

/** One remembered translation. Short keys: an episode holds thousands of them in one blob. */
export interface TmEntry {
  /** The translation. */
  t: string;
  /** The engine that made it ("llm", "google", "youtube", "shared"). */
  e: string;
  /** The tier: "fast" (live pipeline) or "refined" (background rewrite). */
  q?: "fast" | "refined";
  /** The prompt version, once prompts are versioned. */
  v?: string;
}
export type TmMeta = Omit<TmEntry, "t">;

/** Where memories persist. jobs.ts gives the app's blob store; tests give a Map. */
export interface TmBackend {
  load: (epId: string, lang: string) => Promise<string | null>;
  save: (epId: string, lang: string, data: string) => Promise<void>;
  /** The target language the memory belongs to (zh-CN / zh-TW). */
  lang: () => string;
  /** Debounce before a write, in ms. */
  delay?: number;
}

/** One episode's memory in one language, bound to the backend that loaded it. */
interface Book { entries: Map<string, TmEntry>; store: TmBackend; timer?: ReturnType<typeof setTimeout>; dirty: boolean }

// ---- source key --------------------------------------------------------------------------------------------

const EDGE_PUNCT = /^[\p{P}\s]+|[\p{P}\s]+$/gu;

/** The form two lines must share to share a translation: NFKC, curly apostrophes straightened, whitespace
 *  collapsed, lower case, punctuation stripped from both ends (inner punctuation stays: "U.S." ≠ "US"). */
export function normalizeSource(text: string): string {
  return text.normalize("NFKC").replace(/[‘’]/g, "'").replace(/\s+/g, " ").toLowerCase().replace(EDGE_PUNCT, "");
}

const enc = new TextEncoder();

/** FNV-1a 64 over UTF-8, as 16 hex digits. Two 32-bit halves instead of BigInt: the prime is 2^40 + 0x1b3,
 *  so h·p = h·0x1b3 + (lo << 40), and every partial product stays below 2^53. */
function fnv1a64(text: string): string {
  let hi = 0xcbf29ce4, lo = 0x84222325;
  for (const byte of enc.encode(text)) {
    lo = (lo ^ byte) >>> 0;
    const pLo = lo * 0x1b3;
    const carry = Math.floor(pLo / 0x100000000);
    hi = (hi * 0x1b3 + carry + ((lo << 8) >>> 0)) >>> 0;
    lo = pLo >>> 0;
  }
  return hi.toString(16).padStart(8, "0") + lo.toString(16).padStart(8, "0");
}

/** The memory key of a source line, or null for a line with nothing to translate. */
export function sourceKey(text: string): string | null {
  const norm = normalizeSource(text);
  return norm ? fnv1a64(norm) : null;
}

// ---- store -------------------------------------------------------------------------------------------------

/** Without a backend the memory lives for the session only. */
let backend: TmBackend = { load: async () => null, save: async () => {}, lang: () => "zh-CN" };
const books = new Map<string, Promise<Book>>();
const bookId = (epId: string, lang: string) => `${epId}\u0000${lang}`;

export function configureMemory(b: TmBackend) {
  backend = b;
  books.clear();
}

function book(epId: string): Promise<Book> {
  const store = backend, lang = store.lang();
  const id = bookId(epId, lang);
  let p = books.get(id);
  if (!p) {
    p = store.load(epId, lang).then(
      (raw) => {
        const entries = new Map<string, TmEntry>();
        try {
          const parsed = raw ? (JSON.parse(raw) as { items?: Record<string, TmEntry> }) : null;
          for (const [k, v] of Object.entries(parsed?.items ?? {})) if (v && typeof v.t === "string" && v.t) entries.set(k, v);
        } catch { /* a broken blob starts an empty memory */ }
        return { entries, store, dirty: false };
      },
      () => ({ entries: new Map<string, TmEntry>(), store, dirty: false }),
    );
    books.set(id, p);
  }
  return p;
}

const serialize = (b: Book) => JSON.stringify({ ver: 1, items: Object.fromEntries(b.entries) });

function schedule(epId: string, lang: string, b: Book) {
  b.dirty = true;
  if (b.timer) clearTimeout(b.timer);
  b.timer = setTimeout(() => { b.timer = undefined; void write(epId, lang, b); }, b.store.delay ?? 800);
}

async function write(epId: string, lang: string, b: Book) {
  if (!b.dirty) return;
  b.dirty = false;
  await b.store.save(epId, lang, serialize(b)).catch(() => { b.dirty = true; });
}

// ---- API ---------------------------------------------------------------------------------------------------

export async function lookup(epId: string, text: string): Promise<TmEntry | null> {
  const key = sourceKey(text);
  if (!key) return null;
  return (await book(epId)).entries.get(key) ?? null;
}

/** Remembers one translation (the newest wins). Empty translations are not remembered. */
export async function put(epId: string, text: string, translation: string, meta: TmMeta): Promise<void> {
  await putMany(epId, [[text, translation]], meta);
}

/** Remembers several translations with one write. */
export async function putMany(epId: string, pairs: Iterable<[string, string | null | undefined]>, meta: TmMeta): Promise<void> {
  const lang = backend.lang();
  const b = await book(epId);
  let changed = false;
  for (const [text, translation] of pairs) {
    const key = sourceKey(text);
    const t = translation?.trim();
    if (!key || !t) continue;
    const old = b.entries.get(key);
    if (old && old.t === t && old.e === meta.e && old.q === meta.q && old.v === meta.v) continue;
    b.entries.set(key, { t, ...meta });
    changed = true;
  }
  if (changed) schedule(epId, lang, b);
}

/** A translation for each segment from memory, null where none (or none that `accept` takes). */
export async function fillFromMemory(epId: string, segments: Segment[], accept?: (e: TmEntry) => boolean): Promise<(string | null)[]> {
  const b = await book(epId);
  return segments.map((s) => {
    const key = sourceKey(s.text);
    const hit = key ? b.entries.get(key) : undefined;
    return hit && (!accept || accept(hit)) ? hit.t : null;
  });
}

/** Seeds the memory from an index-aligned items[] (translations made before the memory existed).
 *  Lines the memory already knows keep their entry. */
export async function importItems(epId: string, segments: Segment[], items: (string | null)[], meta: TmMeta): Promise<void> {
  const lang = backend.lang();
  const b = await book(epId);
  let changed = false;
  segments.forEach((s, i) => {
    const key = sourceKey(s.text);
    const t = items[i]?.trim();
    if (!key || !t || b.entries.has(key)) return;
    b.entries.set(key, { t, ...meta });
    changed = true;
  });
  if (changed) schedule(epId, lang, b);
}

/** Removes all refined entries for an episode (e.g. before a full retranslation) so refine re-runs from scratch. */
export async function clearRefinedMemory(epId: string): Promise<void> {
  const lang = backend.lang();
  const b = await book(epId);
  let changed = false;
  for (const [k, v] of b.entries) {
    if (v.q === "refined") {
      b.entries.delete(k);
      changed = true;
    }
  }
  if (changed) schedule(epId, lang, b);
}

/** Writes a pending change now instead of after the debounce. */
export async function flush(epId: string): Promise<void> {
  const lang = backend.lang();
  const p = books.get(bookId(epId, lang));
  if (!p) return;
  const b = await p;
  if (b.timer) { clearTimeout(b.timer); b.timer = undefined; }
  await write(epId, lang, b);
}
