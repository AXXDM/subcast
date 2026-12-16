// Bespoke frosted-glass tooltip rendered via portal so hover hints appear quickly,
// never clip inside overflow containers, and match SubCast's visual system.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

interface TipPos {
  x: number;
  y: number;
  below: boolean;
}

export function Tooltip({
  label,
  shortcut,
  side = "top",
  delay = 90,
  disabled = false,
  children,
}: {
  label: string;
  shortcut?: string;
  side?: "top" | "bottom";
  delay?: number;
  disabled?: boolean;
  children: ReactNode;
}) {
  const anchorRef = useRef<HTMLSpanElement>(null);
  const tipRef = useRef<HTMLSpanElement>(null);
  const timerRef = useRef<number | undefined>(undefined);
  const [pos, setPos] = useState<TipPos | null>(null);

  const hide = () => {
    window.clearTimeout(timerRef.current);
    timerRef.current = undefined;
    setPos(null);
  };

  useEffect(() => {
    if (disabled) hide();
  }, [disabled]);

  const measureAndShow = () => {
    if (disabled || !label) return;
    const el = anchorRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (!rect.width && !rect.height) return;
    const below = side === "bottom" || (side === "top" && rect.top < 44);
    const x = Math.max(24, Math.min(rect.left + rect.width / 2, window.innerWidth - 24));
    const y = below ? rect.bottom + 7 : rect.top - 7;
    setPos({ x, y, below });
  };

  useLayoutEffect(() => {
    if (!pos || !tipRef.current || !anchorRef.current) return;
    const tipRect = tipRef.current.getBoundingClientRect();
    const anchorRect = anchorRef.current.getBoundingClientRect();
    const pad = 10;
    const half = tipRect.width / 2;
    const clampedX = tipRect.width + pad * 2 >= window.innerWidth
      ? window.innerWidth / 2
      : Math.max(pad + half, Math.min(pos.x, window.innerWidth - pad - half));
    const nextBelow = !pos.below && pos.y - tipRect.height < pad ? true : pos.below;
    const nextY = nextBelow !== pos.below ? anchorRect.bottom + 7 : pos.y;
    if (Math.abs(clampedX - pos.x) > 0.5 || nextBelow !== pos.below) {
      setPos({ x: clampedX, y: nextY, below: nextBelow });
    }
  }, [pos]);

  const scheduleShow = () => {
    if (disabled || !label) return;
    window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(measureAndShow, delay);
  };

  useEffect(() => {
    if (!pos) return;
    const onScrollOrKey = (e: Event) => {
      if (e.type !== "keydown" || (e as KeyboardEvent).key === "Escape") hide();
    };
    window.addEventListener("scroll", onScrollOrKey, true);
    window.addEventListener("keydown", onScrollOrKey, true);
    window.addEventListener("blur", hide);
    return () => {
      window.removeEventListener("scroll", onScrollOrKey, true);
      window.removeEventListener("keydown", onScrollOrKey, true);
      window.removeEventListener("blur", hide);
    };
  }, [pos]);

  useEffect(() => () => window.clearTimeout(timerRef.current), []);

  return (
    <span
      ref={anchorRef}
      className="tip-anchor"
      onPointerEnter={scheduleShow}
      onPointerLeave={hide}
      onPointerDown={hide}
      onFocus={scheduleShow}
      onBlur={hide}
    >
      {children}
      {pos &&
        createPortal(
          <span
            ref={tipRef}
            role="tooltip"
            className={`ui-tip${pos.below ? " below" : ""}`}
            style={{ left: pos.x, top: pos.y }}
          >
            <span>{label}</span>
            {shortcut && <kbd className="tip-kbd">{shortcut}</kbd>}
          </span>,
          document.body,
        )}
    </span>
  );
}
