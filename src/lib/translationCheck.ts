// Pure detection of failed or untranslated subtitle segments (missing, empty on real speech, or echoed source).

const NON_SPEECH_RE = /\[[^\]]*\]|\([^)]*\)|♪+|>>/g;
const CJK_RE = /[\u4e00-\u9fff]/;
const KANA_RE = /[\u3040-\u30ff]/;
const LETTER_RE = /[\p{L}]/u;
const LETTERS_GLOBAL_RE = /\p{L}/gu;

function norm(s: string): string {
  return s
    .replace(/>>/g, " ")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** True when `zh` is missing or still untranslated foreign text for a spoken `orig` subtitle segment. */
export function isUntranslated(orig: string, zh: string | null | undefined): boolean {
  if (zh == null) return true;
  const spoken = orig.replace(NON_SPEECH_RE, " ");
  if (!LETTER_RE.test(spoken)) return false;
  if (CJK_RE.test(orig) && !KANA_RE.test(orig)) return false;
  if (zh.trim() === "") return true;

  const nOrig = norm(orig);
  const nZh = norm(zh);

  if (KANA_RE.test(orig) && KANA_RE.test(zh) && nZh === nOrig && nOrig.length >= 10) {
    return true;
  }
  if (CJK_RE.test(zh)) return false;

  const origWords = nOrig ? nOrig.split(" ").length : 0;
  const zhWords = nZh ? nZh.split(" ").length : 0;
  const origLetters = (nOrig.match(LETTERS_GLOBAL_RE) ?? []).length;
  const zhLetters = (nZh.match(LETTERS_GLOBAL_RE) ?? []).length;

  if (nZh === nOrig && (origWords >= 3 || origLetters >= 15)) return true;
  if (origWords >= 4 && origLetters >= 20 && zhWords >= 4 && zhLetters >= 16) return true;
  return false;
}

/** Returns indices of all segments that need translation or re-translation. */
export function untranslatedIndices(
  segments: readonly { text: string }[],
  items: readonly (string | null | undefined)[] | undefined,
): number[] {
  const out: number[] = [];
  for (let i = 0; i < segments.length; i++) {
    if (isUntranslated(segments[i].text, items?.[i])) out.push(i);
  }
  return out;
}
