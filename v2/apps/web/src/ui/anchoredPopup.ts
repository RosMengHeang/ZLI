import { type RefObject, useCallback, useLayoutEffect, useState } from "react";
import { useExternalStore } from "../runtime/useExternalStore.js";

type Rect = { left: number; top: number; right: number; bottom: number };

/**
 * Where every open anchored popup sits. The Browser panel's page is a native view drawn over the whole web
 * page, so no z-index lifts a popup above it; the page steps aside while a popup overlaps it.
 */
const floating = new Map<object, Rect>();
const floatingListeners = new Set<() => void>();

function setFloating(owner: object, rect: Rect | undefined) {
  if (rect) floating.set(owner, rect);
  else if (!floating.delete(owner)) return;
  for (const listener of floatingListeners) listener();
}

/** Whether an open anchored popup overlaps `target`, so a native view drawn there must step aside. */
export function usePopupOver(target: RefObject<HTMLElement | null>): boolean {
  const subscribe = useCallback((listener: () => void) => {
    floatingListeners.add(listener);
    return () => floatingListeners.delete(listener);
  }, []);
  const snapshot = () => {
    const node = target.current;
    if (!node || floating.size === 0) return false;
    const box = node.getBoundingClientRect();
    for (const rect of floating.values()) {
      if (rect.left < box.right && rect.right > box.left && rect.top < box.bottom && rect.bottom > box.top) return true;
    }
    return false;
  };
  return useExternalStore(subscribe, snapshot, () => false);
}

/** Where a popup sits next to its trigger, as fixed-position styles. */
export type AnchoredPlacement = { left: number; maxHeight: number; minWidth?: number } & (
  | { top: number }
  | { bottom: number }
);

/**
 * Whether a scroll event moved `anchor`, so a popup placed next to it is now out of place. Only scrolling
 * the page or one of the anchor's ancestors moves it; an agent's log scrolling in another tile does not.
 */
export function scrollMovesAnchor(event: Event, anchor: Element | null | undefined): boolean {
  if (!anchor) return true;
  return event.target instanceof Node && event.target.contains(anchor);
}

/**
 * Places an open popup beside its trigger: on the `prefer` side when it fits there, else on the side it fits,
 * else on the roomier side. It places the popup again whenever the popup changes size, because items can
 * arrive while it is open, and a menu placed above its trigger for one item would grow out of the window.
 * Returns undefined while closed and until the first measurement, so the popup can render hidden first.
 */
export function useAnchoredPlacement(
  open: boolean,
  triggerRef: RefObject<HTMLElement | null>,
  popupRef: RefObject<HTMLElement | null>,
  {
    prefer,
    align,
    gap,
    edge,
    matchWidth = false,
  }: { prefer: "above" | "below"; align: "start" | "end"; gap: number; edge: number; matchWidth?: boolean },
): AnchoredPlacement | undefined {
  const [placement, setPlacement] = useState<AnchoredPlacement>();

  useLayoutEffect(() => {
    if (!open) {
      setPlacement(undefined);
      return;
    }
    const popup = popupRef.current;
    if (!popup) return;
    const place = () => {
      const anchor = triggerRef.current?.getBoundingClientRect();
      if (!anchor) return;
      // The list scrolls once maxHeight caps it, so its full height comes from scrollHeight.
      const list = popup.querySelector<HTMLElement>(".picker-list");
      const height = popup.offsetHeight + (list ? list.scrollHeight - list.clientHeight : 0);
      const minWidth = matchWidth ? anchor.width : undefined;
      const width = Math.max(popup.offsetWidth, minWidth ?? 0);
      const above = anchor.top - gap - edge;
      const below = window.innerHeight - anchor.bottom - gap - edge;
      const other = prefer === "above" ? "below" : "above";
      const room = (side: "above" | "below") => (side === "above" ? above : below);
      const side = height <= room(prefer) ? prefer : height <= room(other) ? other : above >= below ? "above" : "below";
      const start = align === "end" ? anchor.right - width : anchor.left;
      const left = Math.max(edge, Math.min(start, window.innerWidth - width - edge));
      const next: AnchoredPlacement = {
        left,
        ...(minWidth === undefined ? {} : { minWidth }),
        ...(side === "above"
          ? { bottom: window.innerHeight - anchor.top + gap, maxHeight: above }
          : { top: anchor.bottom + gap, maxHeight: below }),
      };
      setPlacement((current) => (current && samePlacement(current, next) ? current : next));
      const shown = Math.min(height, next.maxHeight);
      const top = "top" in next ? next.top : window.innerHeight - next.bottom - shown;
      setFloating(owner, { left, top, right: left + width, bottom: top + shown });
    };
    const owner = {};
    place();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(place);
    observer?.observe(popup);
    return () => {
      observer?.disconnect();
      setFloating(owner, undefined);
    };
  }, [open, triggerRef, popupRef, prefer, align, gap, edge, matchWidth]);

  return placement;
}

function samePlacement(a: AnchoredPlacement, b: AnchoredPlacement): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof AnchoredPlacement>;
  for (const key of keys) if ((a as Record<string, number>)[key] !== (b as Record<string, number>)[key]) return false;
  return true;
}
