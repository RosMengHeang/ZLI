import type { MachineSummary } from "@zli-v2/contracts";

import type { MachineBridge } from "../runtime/bridge.js";
import { isAsleep } from "./machineStatus.js";

/** Connects to a machine, waking its sandbox first when it sleeps. */
export async function connectMachine(machine: MachineBridge, entry: MachineSummary): Promise<void> {
  const { cloud } = entry;
  if (cloud && machine.cloud && isAsleep(entry))
    await machine.cloud.resume({ provider: cloud.provider, remoteId: cloud.remoteId, label: entry.label });
  else await machine.connect(entry.machineId);
}

/** A computer that shares only some projects takes no chats from here. */
export const sharesOnlyProjects = (entry: MachineSummary) =>
  entry.peer !== undefined && entry.peer.grant.mode !== "full";
