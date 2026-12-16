/**
 * [INPUT]: depends on globalThis.__EVAL_LLM__, set by appTranslate.mjs before the app modules load.
 * [OUTPUT]: exports llmChat, the one runtime value src/lib/ai.ts takes from src/lib/api.ts.
 * [POS]: stands in for src/lib/api.ts (Tauri IPC) when the harness runs the app's translation code under node;
 *        appTranslate.mjs's resolve hook routes "./api" imports from src/lib here.
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */
export function llmChat(opts) {
  const impl = globalThis.__EVAL_LLM__;
  if (!impl) throw new Error("eval: no LLM configured (TRANSLATE_BASE_URL / TRANSLATE_MODEL)");
  return impl(opts);
}
