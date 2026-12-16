/**
 * [INPUT]: depends on react (useEffect, useLayoutEffect, useRef, useState) and react-dom (createPortal).
 * [OUTPUT]: exports Popover, a viewport-clamped portal overlay that never gets clipped by scrollable ancestors.
 * [POS]: shared UI overlay primitive used by dropdown menus and settings popovers across all panels.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";

export interface PopoverProps {
  open: boolean;
  onClose: () => void;
  anchorRef: RefObject<HTMLElement | null>;
  align?: "left" | "right" | "center";
  side?: "bottom" | "top";
  gap?: number;
  className?: string;
  role?: "dialog" | "menu";
  ariaLabel?: string;
  children: ReactNode;
}

/** Portals floating popovers/menus into `document.body` and clamps coordinates within the viewport. */
export function Popover({
  open,
  onClose,
  anchorRef,
  align = "right",
  side = "bottom",
  gap = 6,
  className,
  role = "dialog",
  ariaLabel,
  children,
}: PopoverProps) {
  const popRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }

    const reposition = () => {
      const a = anchorRef.current?.getBoundingClientRect();
      const el = popRef.current;
      if (!a || !el) return;

      const pad = 12;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      // Measure unscaled layout box (offsetWidth/Height) so enter animations with scale() don't skew bounds.
      const rawW = el.offsetWidth || el.getBoundingClientRect().width;
      const rawH = el.offsetHeight || el.getBoundingClientRect().height;
      const popW = Math.min(rawW, Math.max(0, vw - pad * 2));
      const popH = Math.min(rawH, Math.max(0, vh - pad * 2));

      const rawLeft = align === "left"
        ? a.left
        : align === "center"
          ? a.left + (a.width - popW) / 2
          : a.right - popW;
      const left = Math.round(Math.max(pad, Math.min(vw - pad - popW, rawLeft)));

      const spaceBelow = vh - a.bottom - gap - pad;
      const spaceAbove = a.top - gap - pad;
      let placeTop = side === "top";
      if (!placeTop && popH > spaceBelow && spaceAbove > spaceBelow) placeTop = true;
      else if (placeTop && popH > spaceAbove && spaceBelow > spaceAbove) placeTop = false;

      const rawTop = placeTop ? a.top - gap - popH : a.bottom + gap;
      const top = Math.round(Math.max(pad, Math.min(vh - pad - popH, rawTop)));

      setPos((prev) => (prev && prev.left === left && prev.top === top ? prev : { left, top }));
    };

    reposition();
    const onScroll = (e: Event) => {
      if (e.target instanceof Node && popRef.current?.contains(e.target)) return;
      reposition();
    };
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", onScroll, true);
    const ro = typeof ResizeObserver !== "undefined" && popRef.current
      ? new ResizeObserver(reposition)
      : null;
    if (ro && popRef.current) ro.observe(popRef.current);

    return () => {
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", onScroll, true);
      ro?.disconnect();
    };
  }, [open, anchorRef, align, side, gap]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (popRef.current?.contains(target) || anchorRef.current?.contains(target)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open, onClose, anchorRef]);

  if (!open) return null;

  return createPortal(
    <div
      ref={popRef}
      className={className ? `ui-portal-pop ${className}` : "ui-portal-pop"}
      role={role}
      aria-label={ariaLabel}
      style={pos ? { left: pos.left, top: pos.top } : { left: -9999, top: -9999, visibility: "hidden" }}
    >
      {children}
    </div>,
    document.body,
  );
}
