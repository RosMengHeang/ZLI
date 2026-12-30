import type { MachineStep, MachineSummary } from "@zli-v2/contracts";

import type { BadgeTone } from "../ui/Badge.js";

export type MachineStatus = { text: string; tone: BadgeTone; busy?: true; detail?: string };

const STEPS: Record<MachineStep, string> = {
  waking: "Waking up",
  "signing-in": "Signing in",
  "installing-node": "Installing Node.js",
  "installing-zli": "Installing ZLI",
  starting: "Starting ZLI",
};

/** Whether this is a cloud sandbox that is paused or stopped, as far as ZLI last saw. */
export function isAsleep(machine: MachineSummary): boolean {
  return machine.cloud?.state === "paused" || machine.cloud?.state === "stopped";
}

/**
 * One short status per machine. A dropped link and a stopped runtime read differently: after a drop the host
 * most likely still runs the agents; when stopped, nothing runs there until it is started again.
 */
export function machineStatus(machine: MachineSummary): MachineStatus {
  if (machine.kind === "local") return { text: "Running", tone: "success" };
  const detail = machine.problem?.message;
  const withDetail = (status: MachineStatus): MachineStatus => (detail ? { ...status, detail } : status);
  if (machine.link === "checking" || machine.link === "connecting") {
    return { text: machine.step ? STEPS[machine.step] : "Connecting", tone: "working", busy: true };
  }
  if (machine.link === "connected") return { text: "Connected", tone: "success" };
  if (isAsleep(machine) && machine.link !== "failed") {
    return {
      text: machine.cloud?.state === "paused" ? "Paused" : "Stopped",
      tone: "quiet",
      detail: "Asleep. Its files are kept, and opening it wakes it.",
    };
  }
  if (machine.runtime === "stopped" && machine.cloud && machine.link !== "failed") {
    return { text: "ZLI stopped", tone: "neutral", detail: "ZLI is not running there. Open it to start ZLI again." };
  }
  if (machine.runtime === "stopped" && !machine.cloud) {
    return {
      text: "Stopped",
      tone: "neutral",
      detail: "ZLI is not running on the host. Start it to keep working there.",
    };
  }
  switch (machine.problem?.code) {
    case "host-unknown":
      return withDetail({ text: "Host key not trusted", tone: "warning" });
    case "host-key-changed":
      return withDetail({ text: "Host key changed", tone: "danger" });
    case "auth-failed":
      return withDetail({ text: "Sign-in failed", tone: "danger" });
    case "not-installed":
      return withDetail({ text: "Launcher missing", tone: "danger" });
    case "needs-node":
      return withDetail({ text: "Needs Node.js 24", tone: "warning" });
    case "unsupported-host":
      return withDetail({ text: "Host not supported", tone: "danger" });
    case "install-failed":
      return withDetail({ text: "Install failed", tone: "danger" });
    case "incompatible":
      return withDetail({ text: "Needs an update", tone: "danger" });
    case "revoked":
      return withDetail({ text: "Access revoked", tone: "danger" });
    case "approval-declined":
      return withDetail({ text: "Declined by host", tone: "warning" });
    default:
      break;
  }
  if (machine.link === "disconnected") {
    return {
      text: "Disconnected",
      tone: "warning",
      detail: detail ?? "The link dropped. Agents on the host keep running; reconnect to see them.",
    };
  }
  if (machine.link === "failed") return withDetail({ text: "Cannot connect", tone: "danger" });
  return { text: "Not connected", tone: "quiet" };
}

/** Whether the window can show this machine now: connected, or dropped after showing its last state. */
export function canShow(machine: MachineSummary): boolean {
  return machine.kind === "local" || machine.link === "connected" || machine.link === "disconnected";
}
