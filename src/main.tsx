import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import MobileApp from "./mobile/MobileApp";
import "./styles.css";
import "./polish.css";
import { IS_MAC } from "./lib/i18n";
import { initThemeFromCache } from "./lib/theme";

// Only macOS draws its window buttons inside the page (overlay title bar); Windows and Linux have a native title bar.
document.documentElement.classList.toggle("is-mac", IS_MAC);
initThemeFromCache();

// Never leave a blank window: show startup failures.
const showFatal = (msg: string) => {
  const el = document.createElement("pre");
  el.style.cssText = "position:fixed;left:0;right:0;bottom:0;margin:0;padding:12px;background:#b42318;color:#fff;font:12px monospace;white-space:pre-wrap;z-index:99";
  el.textContent = msg;
  document.body.appendChild(el);
};
window.addEventListener("error", (e) => showFatal(`${e.message}\n${String(e.error?.stack ?? "").split("\n").slice(0, 4).join("\n")}`));
// An interrupted media play() or a cancelled request is expected, not a failure.
const benign = (r: unknown) => /AbortError|aborted|interrupted by a (new load|call to pause)/i.test(String((r as Error)?.name ?? "") + String((r as Error)?.message ?? r));
window.addEventListener("unhandledrejection", (e) => { if (!benign(e.reason)) showFatal(String((e.reason as Error)?.stack ?? e.reason)); });

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    {__MOBILE__ ? <MobileApp /> : <App />}
  </React.StrictMode>,
);
