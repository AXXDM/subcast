// Browse a Quark Drive folder and turn a video into a standalone episode. Nothing is downloaded at import:
// the episode keeps the file id and the player asks Rust for a loopback address when it opens.
import { useEffect, useState } from "react";
import { ChevronLeft, Film, Folder, Loader2, Plus } from "lucide-react";
import { api, errorText, type QuarkEntry, type QuarkStatus } from "../lib/api";
import { useStore } from "../store";
import { t } from "../lib/i18n";

const MEDIA = /\.(mp4|m4v|mov|mkv|webm|flv|avi|ts|mp3|m4a|aac|wav|flac|ogg)$/i;

function size(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${Math.round(n / 1024 ** 2)} MB`;
  return `${Math.max(1, Math.round(n / 1024))} KB`;
}

export function QuarkPanel({ onDone }: { onDone: () => void }) {
  const [status, setStatus] = useState<QuarkStatus | null>(null);
  const [entries, setEntries] = useState<QuarkEntry[] | null>(null);
  const [path, setPath] = useState<{ fid: string; name: string }[]>([{ fid: "0", name: t("夸克网盘") }]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = (fid: string) => {
    setEntries(null);
    setError(null);
    api.quarkList(fid).then(setEntries).catch((e) => setError(errorText(e)));
  };

  useEffect(() => {
    let live = true;
    api.quarkStatus()
      .then((s) => {
        if (!live) return;
        setStatus(s);
        if (s.connected) load("0");
      })
      .catch((e) => live && setStatus({ connected: false, detail: errorText(e), entries: 0 }));
    return () => { live = false; };
  }, []);

  const add = async (entry: QuarkEntry) => {
    setBusy(entry.fid);
    setError(null);
    try {
      const ep = await api.quarkImport(entry.fid, entry.name, { size: entry.size, cover: entry.thumbnail, duration: entry.duration });
      const s = useStore.getState();
      await s.reloadSingles();
      s.notify(t("已加入学习库：{name}", { name: ep.title }));
      s.openEpisode(ep);
      onDone();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  if (!status) {
    return <div className="add-empty"><Loader2 size={16} className="spin muted" /></div>;
  }
  if (!status.connected) {
    return (
      <div className="add-empty">
        <p className="muted small">{status.detail || t("还没有连接夸克网盘")}</p>
        <p className="muted small">
          {t("先在本机登录夸克网盘（或把授权写入应用数据目录的 quark.json），再回到这里。")}
        </p>
      </div>
    );
  }

  return (
    <div className="quark-panel">
      <div className="quark-path">
        <button className="icon-btn" disabled={path.length < 2} onClick={() => { const next = path.slice(0, -1); setPath(next); load(next[next.length - 1].fid); }} aria-label={t("返回上一级")}>
          <ChevronLeft size={16} />
        </button>
        <span className="clamp1">{path.map((p) => p.name).join(" / ")}</span>
      </div>
      {error && <p className="error-text">{error}</p>}
      {!entries ? (
        <div className="add-empty"><Loader2 size={16} className="spin muted" /></div>
      ) : !entries.filter((e) => e.isDir || MEDIA.test(e.name)).length ? (
        <div className="add-empty"><p className="muted small">{t("这个文件夹里没有视频。")}</p></div>
      ) : (
        <div className="quark-list">
          {entries.filter((e) => e.isDir || MEDIA.test(e.name)).map((e) => (
            <div key={e.fid} className={`quark-row ${e.isDir ? "dir" : ""}`}>
              <button
                className="quark-main"
                onClick={() => e.isDir ? (setPath([...path, { fid: e.fid, name: e.name }]), load(e.fid)) : void add(e)}
                disabled={busy != null}
              >
                {e.isDir ? <Folder size={16} /> : <Film size={16} />}
                <span className="clamp1">{e.name}</span>
                {!e.isDir && <span className="muted small">{size(e.size)}</span>}
              </button>
              {!e.isDir && (
                <button className="btn ghost sm" onClick={() => void add(e)} disabled={busy != null} aria-label={t("加入学习库")}>
                  {busy === e.fid ? <Loader2 size={14} className="spin" /> : <Plus size={14} />}
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
