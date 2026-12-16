import { useEffect, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ExternalLink, X } from "lucide-react";
import { CHANGELOG, type ChangelogItemKind } from "../lib/changelog";
import { t, tk } from "../lib/i18n";
import { useUpdate } from "../lib/updater";
import { useStore } from "../store";
import { Modal } from "./Chrome";

const KIND_LABEL: Record<ChangelogItemKind, string> = {
  new: tk("新增"),
  improve: tk("优化"),
  fix: tk("修复"),
};

const RELEASES_URL = "https://github.com/joeseesun/subcast/releases";

/** Clean reverse-chronological changelog modal linking current version, hot-update build, and pending release notes. */
export function ChangelogModal() {
  const close = useStore((s) => s.closeChangelog);
  const uiBuild = useStore((s) => s.uiBuild);
  const { phase, version: pendingVer, notes: pendingNotes } = useUpdate();
  const [appVer, setAppVer] = useState<string>("0.3.15");

  useEffect(() => {
    void getVersion().then(setAppVer).catch(() => {});
  }, []);

  const hasPending = (phase === "available" || phase === "ready") && !!pendingVer;

  return (
    <Modal title={t("更新日志")} onClose={close} wide>
      <div className="cl-body">
        {hasPending && (
          <div className="cl-pending">
            <div className="cl-pending-h">
              <span>{t("即将更新：{version}", { version: pendingVer ?? "" })}</span>
              <span className="cl-tag new">{phase === "ready" ? t("已就绪") : t("可更新")}</span>
            </div>
            {pendingNotes && <p className="cl-pending-notes">{pendingNotes}</p>}
          </div>
        )}
        <div className="cl-list">
          {CHANGELOG.map((entry, idx) => {
            const isCurrent = entry.version === appVer || (idx === 0 && !CHANGELOG.some((c) => c.version === appVer));
            return (
              <section key={entry.version} className={`cl-ver${isCurrent ? " current" : ""}`}>
                <header className="cl-head">
                  <span className="cl-num">v{entry.version}</span>
                  {isCurrent && (
                    <span className="cl-cur">
                      {t("当前")}
                      {uiBuild ? ` · ${t("界面更新 {n}", { n: uiBuild })}` : ""}
                    </span>
                  )}
                  <span className="spacer" />
                  <span className="cl-date">{entry.date}</span>
                </header>
                <ul className="cl-items">
                  {entry.items.map((item, k) => (
                    <li key={k}>
                      <span className={`cl-tag ${item.kind}`}>{t(KIND_LABEL[item.kind])}</span>
                      <span>{t(item.text)}</span>
                    </li>
                  ))}
                </ul>
              </section>
            );
          })}
        </div>
      </div>
      <div className="modal-foot">
        <button type="button" className="btn ghost sm" onClick={() => void openUrl(RELEASES_URL)}>
          <ExternalLink size={13} /> {t("在 GitHub 查看全部发布")}
        </button>
        <span className="spacer" />
        <button type="button" className="btn sm" onClick={close}>
          <X size={13} /> {t("关闭")}
        </button>
      </div>
    </Modal>
  );
}
