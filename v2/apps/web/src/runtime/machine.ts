import type { MachineIdentity, MachineView } from "@zli-v2/contracts";

import { getBridge, type ZliBridge } from "./bridge.js";

/** The machine this page shows. Set once when the page loads; switching machines reloads the page. */
export function currentMachine(bridge: ZliBridge | undefined = getBridge()): MachineIdentity | undefined {
  try {
    return bridge?.machine?.current();
  } catch {
    return undefined;
  }
}

export function isRemoteMachine(bridge: ZliBridge | undefined = getBridge()): boolean {
  return currentMachine(bridge)?.kind === "ssh";
}

/**
 * Whether the runtime this page drives runs on Windows, which picks shells and install commands. A remote host
 * is Linux even when this computer runs Windows.
 */
export function runtimeOnWindows(bridge: ZliBridge | undefined = getBridge()): boolean {
  const machine = currentMachine(bridge);
  if (machine) return machine.platform === "windows";
  return typeof navigator !== "undefined" && navigator.userAgent.includes("Windows");
}

export type { MachineIdentity, MachineView };
