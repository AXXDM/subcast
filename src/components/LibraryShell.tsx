// Unified secondary navigation header grouping notes, recent/saved episodes, singles, downloads, vocabulary, and listening stats under one Library hub.
import { useEffect, type ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";
import { Bookmark, BookMarked, ChartColumn, Download, Link2 } from "lucide-react";
import { t, useLang } from "../lib/i18n";
import { useNotes } from "../lib/notes";
import { useOffline } from "../lib/offline";
import { useDueCount } from "../lib/words";
import { useStore } from "../store";

export type LibraryKind = "notes" | "words" | "downloads" | "singles" | "stats";

const LIBRARY_TAB_KEY = "subcast-library-tab";
const LIBRARY_KINDS: LibraryKind[] = ["notes", "words", "downloads", "singles", "stats"];

export function isLibraryView(kind: string): kind is LibraryKind {
  return (LIBRARY_KINDS as string[]).includes(kind);
}

export function rememberLibraryTab(kind: LibraryKind) {
  try { localStorage.setItem(LIBRARY_TAB_KEY, kind); } catch { /* ignore */ }
}

export function lastLibraryTab(): LibraryKind {
  try {
    const saved = localStorage.getItem(LIBRARY_TAB_KEY);
    return saved && isLibraryView(saved) ? saved : "notes";
  } catch {
    return "notes";
  }
}

export function LibraryShell({ active, children }: { active: LibraryKind; children: ReactNode }) {
  useLang((s) => s.lang);
  const { go, singleCount, learnOn } = useStore(
    useShallow((s) => ({
      go: s.go,
      singleCount: s.singleCount,
      learnOn: s.settings.learnOn,
    })),
  );
  const notesCount = useNotes((s) => s.items.length);
  const savedCount = useOffline((s) => Object.keys(s.saved).length);
  const downloadingCount = useOffline((s) => Object.keys(s.active).length);
  const due = useDueCount();

  useEffect(() => {
    rememberLibraryTab(active);
  }, [active]);

  const items: { kind: LibraryKind; icon: ReactNode; label: string; badge?: number; visible: boolean }[] = [
    { kind: "words", icon: <BookMarked size={14} />, label: t("生词本"), badge: due || undefined, visible: !!learnOn || active === "words" },
    { kind: "downloads", icon: <Download size={14} />, label: t("已下载"), badge: savedCount || undefined, visible: (savedCount + downloadingCount > 0) || active === "downloads" },
    { kind: "notes", icon: <Bookmark size={14} />, label: t("收藏的句子"), badge: notesCount || undefined, visible: true },
    { kind: "singles", icon: <Link2 size={14} />, label: t("我的单集"), badge: singleCount || undefined, visible: singleCount > 0 || active === "singles" },
    { kind: "stats", icon: <ChartColumn size={14} />, label: t("收听统计"), visible: true },
  ];

  return (
    <div className={`lib-shell${active === "stats" ? " is-stats" : ""}`}>
      <div className="lib-subnav-wrap">
        <nav className="lib-subnav" aria-label={t("资料库")}>
          {items.filter((x) => x.visible).map((item) => (
            <button
              key={item.kind}
              type="button"
              className={`lib-tab${active === item.kind ? " on" : ""}`}
              aria-current={active === item.kind ? "page" : undefined}
              onClick={() => go({ kind: item.kind })}
            >
              {item.icon}
              <span>{item.label}</span>
              {item.badge ? <span className="lib-tab-badge">{item.badge > 99 ? "99+" : item.badge}</span> : null}
            </button>
          ))}
        </nav>
      </div>
      {children}
    </div>
  );
}
