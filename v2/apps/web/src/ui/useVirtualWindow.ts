import { type RefObject, useCallback, useEffect, useState } from "react";

export type VirtualWindowOptions = {
  /** Total number of fixed-height rows. */
  count: number;
  /** Approximate or exact row height in pixels. */
  rowHeight: number;
  /** Extra rows rendered above and below the viewport to keep scrolling smooth. */
  overscan?: number;
  /** Below this count, all rows render directly without windowing overhead. */
  threshold?: number;
  /** Optional element wrapping the virtualized rows when header content sits above them in the same scroll box. */
  offsetRef?: RefObject<HTMLElement | null>;
};

export type VirtualWindow = {
  start: number;
  end: number;
  topPadding: number;
  bottomPadding: number;
  virtualized: boolean;
  scrollToIndex(index: number): void;
};

function measureOffsetTop(container: HTMLElement, offsetElement: HTMLElement | null): number {
  if (!offsetElement) return 0;
  return Math.max(
    0,
    offsetElement.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop,
  );
}

/**
 * Computes the visible slice of a long fixed-row-height scroll container.
 * Falls back to rendering all items when below `threshold` or when the container has no measured
 * viewport height (for example in jsdom tests).
 */
export function useVirtualWindow(
  containerRef: RefObject<HTMLElement | null>,
  { count, rowHeight, overscan = 24, threshold = 200, offsetRef }: VirtualWindowOptions,
): VirtualWindow {
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(0);
  const [offsetTop, setOffsetTop] = useState(0);
  const hasItems = count > 0;

  useEffect(() => {
    const element = containerRef.current;
    if (!element || !hasItems) return;
    let raf = 0;
    const sync = () => {
      raf = 0;
      setScrollTop(element.scrollTop);
      setViewportHeight(element.clientHeight);
      setOffsetTop(measureOffsetTop(element, offsetRef?.current ?? null));
    };
    const schedule = () => {
      if (raf === 0) raf = requestAnimationFrame(sync);
    };
    sync();
    element.addEventListener("scroll", schedule, { passive: true });
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : undefined;
    observer?.observe(element);
    if (offsetRef?.current) observer?.observe(offsetRef.current);
    return () => {
      element.removeEventListener("scroll", schedule);
      observer?.disconnect();
      if (raf !== 0) cancelAnimationFrame(raf);
    };
  }, [containerRef, offsetRef, hasItems]);

  const scrollToIndex = useCallback(
    (index: number) => {
      const element = containerRef.current;
      if (!element || index < 0 || index >= count) return;
      if (element.clientHeight <= 0) return;
      const base = measureOffsetTop(element, offsetRef?.current ?? null);
      const top = base + index * rowHeight;
      const bottom = top + rowHeight;
      const viewTop = element.scrollTop;
      const viewBottom = viewTop + element.clientHeight;
      if (top < viewTop) {
        element.scrollTop = Math.max(0, top - rowHeight * 2);
        setScrollTop(element.scrollTop);
      } else if (bottom > viewBottom) {
        element.scrollTop = Math.max(0, bottom - element.clientHeight + rowHeight * 2);
        setScrollTop(element.scrollTop);
      }
    },
    [containerRef, offsetRef, count, rowHeight],
  );

  const virtualized = count > threshold && viewportHeight > 0;
  if (!virtualized) {
    return { start: 0, end: count, topPadding: 0, bottomPadding: 0, virtualized: false, scrollToIndex };
  }

  const relativeScrollTop = Math.max(0, scrollTop - offsetTop);
  const start = Math.max(0, Math.floor(relativeScrollTop / rowHeight) - overscan);
  const visibleCount = Math.ceil(viewportHeight / rowHeight) + overscan * 2;
  const end = Math.min(count, start + visibleCount);

  return {
    start,
    end,
    topPadding: start * rowHeight,
    bottomPadding: Math.max(0, (count - end) * rowHeight),
    virtualized: true,
    scrollToIndex,
  };
}
