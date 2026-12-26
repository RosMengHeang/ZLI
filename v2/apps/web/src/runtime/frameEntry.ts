import type { ZliBridge } from "./bridge.js";
import { machineFrameId } from "./frameMode.js";

/**
 * The bridges the parent page hands to the machines it frames, keyed by machine id. Same origin, so the frame
 * reads its own bridge by reference before any other module of the page runs.
 */
export type FrameBridgeStore = Record<string, ZliBridge | undefined>;

declare global {
  interface Window {
    __zliFrames?: FrameBridgeStore;
  }
}

/**
 * A framed machine's page runs on the bridge its parent page built for it, not on the window's own. Runs before
 * machine storage, which reads the machine from the bridge and then keeps this page's saved state apart.
 */
export function adoptFrameBridge(target: Window & typeof globalThis = window): void {
  const machineId = machineFrameId(target);
  if (!machineId) return;
  const parent = target.parent as Window & typeof globalThis;
  const handed = parent.__zliFrames?.[machineId];
  target.document.documentElement.classList.add("is-machine-frame");
  if (handed) target.zli = handed;
}

if (typeof window !== "undefined") adoptFrameBridge();
