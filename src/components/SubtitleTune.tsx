/**
 * [INPUT]: depends on useStore, Popover, SubtitleStyleEditor, Tooltip, toggleTheater.
 * [OUTPUT]: exports SubtitleTune, the in-player subtitle style trigger & portal popover wrapping SubtitleStyleEditor.
 * [POS]: mounted in playback Controls (always-visible bar button) and over video/audio stages.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { ALargeSmall } from "lucide-react";
import { useStore } from "../store";
import type { Episode } from "../lib/api";
import { t, useLang } from "../lib/i18n";
import { toggleTheater } from "../lib/playerActions";
import { Popover } from "./Popover";
import { SubtitleStyleEditor } from "./SubtitleStyleEditor";
import { Tooltip } from "./Tooltip";

export function SubtitleTune({
  ep,
  variant = "overlay",
  video,
}: {
  ep?: Episode;
  variant?: "overlay" | "bar";
  video?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [openTick, setOpenTick] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  useLang((s) => s.lang);
  const { target, theater } = useStore(useShallow((x) => ({
    target: ep ?? x.current,
    theater: x.theater,
  })));
  const isVideo = video ?? !!target?.videoId;
  const triggerClass = variant === "bar" ? `icon-btn${open ? " on" : ""}` : "sub-tune-btn";

  const toggleOpen = () => {
    setOpen((prev) => {
      const next = !prev;
      if (next) setOpenTick((n) => n + 1);
      return next;
    });
  };

  return (
    <div
      className={`sub-tune${variant === "bar" ? " is-bar" : ""}${open ? " open" : ""}`}
      ref={box}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      <Tooltip label={t("字幕样式")} disabled={open}>
        <button
          type="button"
          className={triggerClass}
          aria-label={t("字幕样式")}
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={toggleOpen}
        >
          <ALargeSmall size={17} />
        </button>
      </Tooltip>
      <Popover
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={box}
        align="right"
        side={variant === "bar" ? "top" : "bottom"}
        gap={8}
        className={`sub-tune-pop${theater ? " in-theater" : ""}`}
        role="dialog"
        ariaLabel={t("字幕样式")}
      >
        <SubtitleStyleEditor
          ep={ep}
          video={isVideo}
          surface="popover"
          snapshotKey={openTick}
          onOpenSettings={() => {
            setOpen(false);
            toggleTheater(false);
            useStore.getState().openSettings("reading");
          }}
        />
      </Popover>
    </div>
  );
}
