/**
 * [INPUT]: none (pure functions, no app imports, so `node src/lib/terms.test.ts` runs them directly)
 * [OUTPUT]: GlossaryTerm / GlossarySpeaker types, extractCandidateTerms(), mentions(), mergeTerms(), mergeSpeakers()
 * [POS]: term layer of the translation pipeline. ai.ts hints the context model with candidates;
 *        showGlossary.ts merges episode glossaries into a show glossary with mergeTerms/mergeSpeakers.
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */

// ---- types ------------------------------------------------------------------------------------------------

/** One glossary entry. `meaning` tells two senses of one source word apart; `user` marks a user-set rendering;
 *  `variants` are the transcript's misheard spellings of `src` (proofread.ts and sentencing correct them). */
export interface GlossaryTerm { src: string; zh: string; meaning?: string; user?: boolean; variants?: string[] }
export interface GlossarySpeaker { name: string; zh?: string; role?: string }

// ---- candidate terms --------------------------------------------------------------------------------------
// Two sources. Capitalised forms (multi-word names, acronyms, camelCase) catch names in cased transcripts.
// Lowercase 1–3-grams catch them in all-lowercase ASR output (Qwen3-ASR, DeepSeek), where the regexes find
// nothing. Candidates only hint the context model, which decides; a false positive costs a few tokens.

const STOP = new Set(`a about above after again against all also am an and any are aren't as at be because been before being below
between both but by can can't cannot could couldn't did didn't do does doesn't doing don't down during each few for from further had
hadn't has hasn't have haven't having he he'd he'll he's her here here's hers herself him himself his how how's i i'd i'll i'm i've if
in into is isn't it it's its itself let's me more most mustn't my myself no nor not of off on once only or other ought our ours
ourselves out over own same shan't she she'd she'll she's should shouldn't so some such than that that's the their theirs them
themselves then there there's these they they'd they'll they're they've this those through to too under until up very was wasn't we
we'd we'll we're we've were weren't what what's when when's where where's which while who who's whom why why's will with won't would
wouldn't you you'd you'll you're you've your yours yourself yourselves yeah yes okay ok oh uh um hmm mm like just really actually
gonna wanna kinda sorta got get gets getting go goes going went gone thing things stuff lot lots kind sort way ways`.split(/\s+/));

/** Everyday words a podcast says often that are never glossary terms. With STOP, it keeps lowercase n-grams to names and jargon. */
const COMMON = new Set(`able absolutely across act actually add age ago agree ahead air allow almost alone along already alright always
amazing amount another answer anybody anyone anything anyway anywhere area around ask asked asking away awesome back bad base basically
become becomes began begin believe best better big bit black body book bottom bring brought build building built business buy call
called came can care case cases certain certainly change changed changes check child children choose city clear clearly close come
comes coming company companies completely could course crazy create created cut data day days deal decide decided deep definitely
different difficult doing done door double early easy eat economy else end ended enough entire especially even ever every everybody
everyone everything exactly example examples excited expect experience explain eye eyes face fact fair fairly family far fast feel
feeling feels felt figure find fine first five focus folks follow food form four free friend friends front full fun funny future game
general generally give given gives giving glad good great group grow guess guy guys half hand happen happened happening happens happy
hard head hear heard help helps high hold home honest honestly hope hour hours house huge human idea ideas imagine important including
incredible information inside instead interesting issue issues job jobs keep kept kids knew know knowing known knows large last late
later learn least leave left less level life light likely line little live living long look looked looking looks lose lost love low
made main make makes making man many matter maybe mean meaning means mind minute minutes model moment money month months morning
move moving much music must name need needed needs never new next nice night nobody none normal nothing notice number numbers obviously
often old one ones open order others outside part particular particularly past pay people percent perhaps person pick place play
played playing point points possible power pretty probably problem problems process product products pull push put question questions
quite rather read ready real reality reason reasons remember rest result right room run running said save saw say saying says second
see seeing seem seems seen sense set seven short show side similar simple since six small social somebody someone something sometimes
somewhere soon sorry sound sounds space speak special start started starting stay step still stop story strong sure system take taken
takes taking talk talked talking team tell telling ten term terms thank thanks think thinking third though thought three time times
today together told tomorrow took top totally toward true truly try trying turn turned two type understand unless use used useful
uses using usually value want wanted wants watch water week weeks well whatever whole wife win within without wonder word words work
worked working works world worry worth write wrong year years yesterday young`.split(/\s+/));

const WORD = /[a-z][a-z0-9'’.+-]*[a-z0-9+]|[a-z]/g;

/** Lowercase 1–3-grams seen ≥ `min` times, without stopwords at either edge and not made only of common words. */
function lowercaseNgrams(texts: string[], min = 3): Map<string, number> {
  const counts = new Map<string, number>();
  for (const text of texts) {
    const words = (text.toLowerCase().replace(/’/g, "'").match(WORD) ?? []).map((w) => w.replace(/[.'-]+$/, ""));
    for (let i = 0; i < words.length; i++) {
      for (let n = 1; n <= 3 && i + n <= words.length; n++) {
        const gram = words.slice(i, i + n);
        if (STOP.has(gram[0]) || STOP.has(gram[n - 1])) continue;
        if (gram.every((w) => COMMON.has(w) || STOP.has(w))) continue;
        if (n === 1 && (gram[0].length < 3 || /^\d+$/.test(gram[0]))) continue;
        const key = gram.join(" ");
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
  }
  for (const [k, n] of counts) if (n < min) counts.delete(k);
  // A shorter gram that only ever occurs inside a longer one adds nothing ("language" inside "language model").
  const keys = [...counts.keys()];
  for (const k of keys) {
    const n = counts.get(k)!;
    if (keys.some((o) => o !== k && o.length > k.length && (` ${o} `).includes(` ${k} `) && counts.get(o)! >= n)) counts.delete(k);
  }
  return counts;
}

/** Recurring names and terms worth a glossary entry: capitalised forms seen twice, then lowercase n-grams seen three times. */
export function extractCandidateTerms(texts: string[], limit = 30): string[] {
  const caps = new Map<string, number>();
  const multiWord = /\b[A-Z][a-zA-Z0-9]+(?:\s+[A-Z][a-zA-Z0-9]+){1,2}\b/g;
  const camelOrAcronym = /\b(?:[A-Z]{2,}[0-9]*|[A-Z][a-z]+[A-Z][A-Za-z0-9]*)\b/g;
  for (const text of texts) {
    for (const m of text.matchAll(multiWord)) caps.set(m[0], (caps.get(m[0]) ?? 0) + 1);
    for (const m of text.matchAll(camelOrAcronym)) caps.set(m[0], (caps.get(m[0]) ?? 0) + 1);
  }
  const out = [...caps].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]).map(([t]) => t);
  const seen = new Set(out.map((t) => t.toLowerCase()));
  // Longer grams first at equal weight: "reinforcement learning" says more than "reinforcement".
  const grams = [...lowercaseNgrams(texts)].sort((a, b) => b[1] * b[0].split(" ").length - a[1] * a[0].split(" ").length);
  for (const [g] of grams) if (!seen.has(g)) { seen.add(g); out.push(g); }
  return out.slice(0, limit);
}

/** Whether `term` occurs in `haystack` (already lowercased) as whole words. */
export function mentions(haystack: string, term: string): boolean {
  const t = term.trim().toLowerCase();
  if (t.length < 2) return false;
  let i = haystack.indexOf(t);
  while (i >= 0) {
    const before = haystack[i - 1], after = haystack[i + t.length];
    if (!(before && /[a-z0-9]/.test(before)) && !(after && /[a-z0-9]/.test(after))) return true;
    i = haystack.indexOf(t, i + 1);
  }
  return false;
}

// ---- merging ----------------------------------------------------------------------------------------------
// A show glossary entry carries `n`: how many episodes produced it. Order is user entries, then n, then age,
// so the stored list is stable and the cap drops one-off terms first.

export type Counted<T> = T & { n: number };

const low = (s?: string) => (s ?? "").trim().toLowerCase();
/** Same entry: same source, unless both carry a sense and the senses differ (two senses may keep two renderings). */
const sameTerm = (a: GlossaryTerm, b: GlossaryTerm) => low(a.src) === low(b.src) && (!a.meaning || !b.meaning || low(a.meaning) === low(b.meaning));
const sameSpeaker = (a: GlossarySpeaker, b: GlossarySpeaker) => low(a.name) === low(b.name);

function mergeCounted<T>(
  base: Counted<T>[],
  incoming: T[],
  same: (a: T, b: T) => boolean,
  pick: (old: Counted<T>, next: T) => Counted<T>,
  isUser: (x: T) => boolean,
  countNew: boolean,
  cap: number,
): Counted<T>[] {
  const out = base.map((x) => ({ ...x }));
  for (const x of incoming) {
    const i = out.findIndex((o) => same(o, x));
    if (i < 0) { out.push({ ...x, n: 1 }); continue; }
    out[i] = { ...pick(out[i], x), n: out[i].n + (countNew ? 1 : 0) };
  }
  return out
    .map((x, i) => ({ x, i }))
    .sort((a, b) => Number(isUser(b.x)) - Number(isUser(a.x)) || b.x.n - a.x.n || a.i - b.i)
    .slice(0, cap)
    .map(({ x }) => x);
}

/** Merges episode terms into show terms. A user rendering wins; otherwise the first rendering stays (one sense, one rendering). */
export function mergeTerms(base: Counted<GlossaryTerm>[], incoming: GlossaryTerm[], countNew = true, cap = 60): Counted<GlossaryTerm>[] {
  return mergeCounted(base, incoming.filter((x) => x.src?.trim() && x.zh?.trim()), sameTerm, (old, next) => {
    const user = !!(old.user || next.user);
    const zh = next.user ? next.zh : old.zh;
    return { ...old, zh, user: user || undefined, meaning: old.meaning || next.meaning || undefined };
  }, (x) => !!x.user, countNew, cap);
}

/** Merges episode speakers into show speakers; fills a missing Chinese name or role, never replaces one. */
export function mergeSpeakers(base: Counted<GlossarySpeaker>[], incoming: GlossarySpeaker[], countNew = true, cap = 20): Counted<GlossarySpeaker>[] {
  return mergeCounted(base, incoming.filter((x) => x.name?.trim()), sameSpeaker, (old, next) => ({
    ...old,
    zh: old.zh || next.zh || undefined,
    role: old.role || next.role || undefined,
  }), () => false, countNew, cap);
}
