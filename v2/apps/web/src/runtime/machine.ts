import type { MachineIdentity, MachineView, PeerGrant } from "@zli-v2/contracts";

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
  const kind = currentMachine(bridge)?.kind;
  return kind === "ssh" || kind === "peer";
}

export function currentPeerGrant(bridge: ZliBridge | undefined = getBridge()): PeerGrant | undefined {
  const machine = currentMachine(bridge);
  return machine?.kind === "peer" ? machine.peerGrant : undefined;
}

/**
 * Whether the runtime this page drives runs on Windows, which picks shells and install commands.
 */
export function runtimeOnWindows(bridge: ZliBridge | undefined = getBridge()): boolean {
  const machine = currentMachine(bridge);
  if (machine) return machine.platform === "windows";
  return typeof navigator !== "undefined" && navigator.userAgent.includes("Windows");
}

export type { MachineIdentity, MachineView };
