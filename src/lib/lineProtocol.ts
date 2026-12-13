/**
 * [INPUT]: none (pure; node runs it without the app)
 * [OUTPUT]: exports parseLineProtocol (the `id|text` line parser) and stripLeadingSpeakerDash
 * [POS]: the wire format shared by the fast tier (ai.ts translateBatch, re-exported there) and the refine tier
 *        (refine.ts). It lives apart from ai.ts so pure modules and node tests can parse without the Tauri bridge.
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */

/** Strips broadcast speaker-change dashes at line start ("- foo", "-foo"), preserving negative numbers ("-5"). */
export const stripLeadingSpeakerDash = (text: string): string => text.replace(/^\s*[-–—]\s*(?!\d)/, "").trimStart();

/** Incremental line parser for compact `id|translation` responses. When `completeOnly` is true, ignores a trailing unterminated line during streaming. */
export function parseLineProtocol(answer: string, ids: number[], completeOnly = false): Map<number, string> {
  const out = new Map<number, string>();
  const want = new Set(ids);
  const cleaned = answer.replace(/^```[^\n]*\n?|\n?```\s*$/g, "");
  const rawLines = cleaned.split(/\r?\n/);
  const limit = completeOnly && !cleaned.endsWith("\n") ? Math.max(0, rawLines.length - 1) : rawLines.length;
  for (let i = 0; i < limit; i++) {
    const line = rawLines[i].trim();
    if (!line) continue;
    const m = line.match(/^(?:\[|【)?(\d+)(?:\]|】)?\s*[|｜]\s*(.*)$/);
    if (!m) continue;
    const id = Number(m[1]);
    if (!want.has(id) || out.has(id)) continue;
    let text = m[2].trim();
    if (text === '""' || text === "''") text = "";
    out.set(id, text);
  }
  return out;
}
