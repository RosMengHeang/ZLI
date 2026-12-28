import { type RefObject, useCallback, useLayoutEffect } from "react";
import { useExternalStore } from "../runtime/useExternalStore.js";

/** Every modal on screen, in the order they opened. */
let openModals: readonly RefObject<HTMLElement | null>[] = [];
const listeners = new Set<() => void>();

function change(next: typeof openModals): void {
  openModals = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Marks an element as a modal over the app for as long as it is mounted. */
export function useOpenModal(ref: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    change([...openModals, ref]);
    return () => change(openModals.filter((modal) => modal !== ref));
  }, [ref]);
}

/**
 * Whether a modal is open over this element. Native views draw above the DOM whatever its z-index, so they have
 * to hide for one. A modal the element sits inside does not cover it, nor does one opened before that.
 */
export function useUnderModal(ref: RefObject<HTMLElement | null>): boolean {
  return useExternalStore(
    subscribe,
    useCallback(() => {
      const own = openModals.findLastIndex((modal) => ref.current !== null && modal.current?.contains(ref.current));
      return openModals.length - 1 > own;
    }, [ref]),
  );
}
