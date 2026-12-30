import type { RuntimeClient } from "@zli-v2/client-runtime";
import { CLOUD_PROVIDER_PLANS, type RemoteMachineConfig } from "@zli-v2/contracts";

import type { ManagedRemoteMachine } from "../MachineSwitcher.js";
import type { MoveMachine } from "./MoveCoordinator.js";

export function localMoveMachine(label: string, runtime: RuntimeClient | undefined): MoveMachine {
  if (!runtime) throw new Error("ZLI is still starting on this computer.");
  return { label, command: (request) => runtime.command(request), projection: () => runtime.projection() };
}

export function remoteMoveMachine(remote: ManagedRemoteMachine | undefined): MoveMachine {
  if (!remote) throw new Error("That machine is not added.");
  const { config } = remote;
  if (config.peer && config.peer.grant.mode !== "full")
    throw new Error(`${config.label} shares only some projects with you, so chats cannot move to or from it.`);
  return {
    label: config.label,
    owner: machineOwner(config),
    // Connecting already copied the newer files there; the running copy keeps its version until it is stopped.
    ...(config.peer
      ? {}
      : {
          howToUpdate: `In Settings > Machines, open its menu, choose Stop ZLI, then ${config.cloud ? "open" : "start"} it again. Agents running there stop; chats are kept.`,
        }),
    command: (request) => remote.command(request),
    projection: () => remote.projection(),
  };
}

/** Says whose computer the work goes to, before the first chat goes there. */
export function machineOwner(config: RemoteMachineConfig): { title: string; message: string } {
  const title = `Send chats to ${config.label}?`;
  if (config.cloud) {
    const company = CLOUD_PROVIDER_PLANS[config.cloud.provider].displayName;
    return {
      title,
      message: `${config.label} is a ${CLOUD_PROVIDER_PLANS[config.cloud.provider].kind} run by ${company}. Your code is stored on their computers.`,
    };
  }
  if (config.peer) {
    const same = config.label.trim().toLowerCase() === config.peer.hostName.trim().toLowerCase();
    return {
      title,
      message: same
        ? `${config.label} is a computer paired with this one. Whoever uses it can read what you send.`
        : `${config.label} is ${config.peer.hostName}, a computer paired with this one. Whoever uses it can read what you send.`,
    };
  }
  return {
    title,
    message: `${config.label} is reached over SSH as ${config.host}. Whoever runs that server can read what you send.`,
  };
}
