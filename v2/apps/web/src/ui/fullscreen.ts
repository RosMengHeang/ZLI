import { useExternalStore } from "../runtime/useExternalStore.js";

function subscribe(listener: () => void): () => void {
  document.addEventListener("fullscreenchange", listener);
  return () => document.removeEventListener("fullscreenchange", listener);
}

const isFullscreen = () => Boolean(document.fullscreenElement);

/** Whether something in the page, such as a video, fills the screen. Native views draw above it, so they have to hide. */
export function useFullscreen(): boolean {
  return useExternalStore(subscribe, isFullscreen);
}
