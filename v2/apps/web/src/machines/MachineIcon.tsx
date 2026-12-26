import type { MachineSummary } from "@zli-v2/contracts";

import { Icon } from "../ui/Icon.js";
import { CloudLogo } from "./CloudLogo.js";

/** Short label naming what kind of remote machine this is, for sidebar detection. */
export function machineKindLabel(entry: Pick<MachineSummary, "kind" | "cloud">): string {
  if (entry.cloud) return "Sandbox";
  return entry.kind === "ssh" ? "SSH" : "Computer";
}

/** What kind of machine this is: a sandbox's service, a server, or a computer that runs ZLI. */
export function MachineIcon({ entry, size = 14 }: { entry: Pick<MachineSummary, "kind" | "cloud">; size?: number }) {
  if (entry.cloud) return <CloudLogo provider={entry.cloud.provider} size={size} />;
  return <Icon name={entry.kind === "ssh" ? "terminal" : "monitor"} size={size} />;
}
