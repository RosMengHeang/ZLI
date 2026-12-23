import {
  CloudCreateInput,
  CloudKeyInput,
  CloudProviderId,
  CloudSandboxActionInput,
  HostKeyTrustInput,
  MachineId,
  MachineSignInInput,
  MoveArrival,
  MoveId,
  MoveRoute,
  MoveStart,
  PeerApproveInput,
  PeerJoinInput,
  PeerRelayConfigInput,
  PeerUpdateGrantInput,
  REMOTE_UNSUPPORTED,
  RemoteMachineInput,
  type SshDiscoveredHost,
  SshHostAlias,
} from "@zli-v2/contracts";
import * as z from "zod";

import type { CloudMachineManager } from "./cloud/CloudMachineManager.js";
import type { HostKeyTrust } from "./hostKeys.js";
import { MachineEpochError, type MachineSwitcher } from "./MachineSwitcher.js";
import type { MoveCoordinator } from "./move/MoveCoordinator.js";
import type { PeerClientManager } from "./peer/PeerClientManager.js";
import type { PeerHostManager } from "./peer/PeerHostManager.js";

/**
 * Channels that act on this computer: its browser views, phones, apps, screen, files picked from disk, and
 * the requests of local agents. While a remote machine is shown, the main window cannot use them, so nothing
 * meant for the host runs here, and no answer given in the host's view lands on a local agent.
 */
export const LOCAL_ONLY_CHANNEL_PREFIXES: readonly string[] = [
  "zli:browser:",
  "zli:mobile",
  "zli:open-in:",
  "zli:capture:",
  "zli:scratch:",
  "zli:dialog:",
  "zli:agents:",
  "zli:remote:",
];

/** Channels whose requests must come from a page loaded for the machine shown now. */
export const EPOCH_CHANNEL_PREFIXES: readonly string[] = ["zli:runtime:"];

type IpcEvent = { sender: unknown };
type Handler = (event: IpcEvent, ...args: unknown[]) => unknown;
type IpcMainLike = { handle(channel: string, handler: Handler): void };

export type GuardContext = {
  isMainWindow(sender: unknown): boolean;
  remoteActive(): boolean;
  epochIsCurrent(epoch: unknown): boolean;
};

export function guardHandler(channel: string, handler: Handler, context: GuardContext): Handler {
  const localOnly = LOCAL_ONLY_CHANNEL_PREFIXES.some((prefix) => channel.startsWith(prefix));
  const epochBound = EPOCH_CHANNEL_PREFIXES.some((prefix) => channel.startsWith(prefix));
  if (!localOnly && !epochBound) return handler;
  return (event, ...args) => {
    if (localOnly && context.remoteActive() && context.isMainWindow(event.sender)) {
      throw new Error("This works only on this computer. Switch to This computer to use it.");
    }
    // The preload adds the page's epoch after the payload.
    if (epochBound && !context.epochIsCurrent(args[1])) throw new MachineEpochError();
    return handler(event, ...args);
  };
}

/**
 * Wraps `ipcMain.handle` so every handler registered afterwards gets the machine checks. Installed before any
 * handler is registered, so a new channel under a guarded prefix is covered without being listed.
 */
export function installMachineIpcGuard(ipcMain: IpcMainLike, context: GuardContext): void {
  const original = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel: string, handler: Handler) => original(channel, guardHandler(channel, handler, context));
}

const MachineIdInput = z.object({ machineId: MachineId });
const SwitchInput = z.object({ machineId: MachineId, epoch: z.number().int().nonnegative() });
const HostInput = z.object({ host: SshHostAlias });
const CloudProviderInput = z.object({ provider: CloudProviderId });
const PeerEnabledInput = z.object({ enabled: z.boolean() });
const PeerRequestIdInput = z.object({ requestId: z.string().min(1).max(100), reason: z.string().max(300).optional() });
const PeerIdInput = z.object({ peerId: z.string().min(1).max(100) });
const PeerInvitePreviewInput = z.object({ inviteCode: z.string().trim().min(1).max(4_096) });

export type MachineIpcExtras = {
  discoverSshHosts?: () => Promise<SshDiscoveredHost[]>;
  cloud?: CloudMachineManager;
  peerHost?: PeerHostManager;
  peerClient?: PeerClientManager;
  moves?: MoveCoordinator;
};

const MoveOpenInput = MoveArrival.extend({ epoch: z.number().int().nonnegative() });
const MoveIdInput = z.object({ moveId: MoveId });
const MoveFindInput = z.object({ moveId: MoveId, on: MachineId });

export function registerMachineIpc(
  ipcMain: IpcMainLike & { on(channel: string, listener: (event: IpcEvent & { returnValue: unknown }) => void): void },
  machines: MachineSwitcher,
  hostKeys: HostKeyTrust,
  isMainWindow: (sender: unknown) => boolean,
  extras: MachineIpcExtras = {},
): void {
  // Synchronous: the page reads its machine before any of its code runs.
  ipcMain.on("zli:machine:identity", (event) => {
    event.returnValue = machines.identify(isMainWindow(event.sender));
  });
  ipcMain.handle("zli:machine:view", () => machines.view());
  ipcMain.handle("zli:machine:unsupported", () => REMOTE_UNSUPPORTED);
  ipcMain.handle("zli:machine:add", (_event, input) => machines.add(RemoteMachineInput.parse(input)));
  ipcMain.handle("zli:machine:remove", (_event, input) => machines.remove(MachineIdInput.parse(input).machineId));
  ipcMain.handle("zli:machine:connect", (_event, input) => machines.connect(MachineIdInput.parse(input).machineId));
  ipcMain.handle("zli:machine:disconnect", (_event, input) =>
    machines.disconnect(MachineIdInput.parse(input).machineId),
  );
  ipcMain.handle("zli:machine:start", (_event, input) => machines.start(MachineIdInput.parse(input).machineId));
  ipcMain.handle("zli:machine:stop", (_event, input) => machines.stop(MachineIdInput.parse(input).machineId));
  ipcMain.handle("zli:machine:switch", (event, input) => {
    if (!isMainWindow(event.sender)) throw new Error("Only the main window switches machines.");
    const parsed = SwitchInput.parse(input);
    return machines.switchTo(parsed.machineId, parsed.epoch);
  });
  ipcMain.handle("zli:machine:scan-host-key", (_event, input) => hostKeys.scan(HostInput.parse(input).host));
  ipcMain.handle("zli:machine:trust-host-key", (_event, input) => hostKeys.trust(HostKeyTrustInput.parse(input)));
  ipcMain.handle("zli:machine:sign-in", (_event, input) => {
    const parsed = MachineSignInInput.parse(input);
    return machines.signIn(parsed.machineId, parsed.password);
  });
  ipcMain.handle("zli:machine:discover-ssh-hosts", () => extras.discoverSshHosts?.() ?? []);
  ipcMain.handle("zli:machine:cloud:status", (_event, input) => {
    if (!extras.cloud) throw new Error("Cloud providers are not available.");
    return extras.cloud.status(CloudProviderInput.parse(input).provider);
  });
  ipcMain.handle("zli:machine:cloud:save-key", (_event, input) => {
    if (!extras.cloud) throw new Error("Cloud providers are not available.");
    const parsed = CloudKeyInput.parse(input);
    return extras.cloud.saveKey(parsed.provider, parsed.apiKey);
  });
  ipcMain.handle("zli:machine:cloud:clear-key", (_event, input) => {
    if (!extras.cloud) throw new Error("Cloud providers are not available.");
    return extras.cloud.clearKey(CloudProviderInput.parse(input).provider);
  });
  ipcMain.handle("zli:machine:cloud:list", (_event, input) => {
    if (!extras.cloud) throw new Error("Cloud providers are not available.");
    return extras.cloud.listSandboxes(CloudProviderInput.parse(input).provider);
  });
  ipcMain.handle("zli:machine:cloud:create", (_event, input) => {
    if (!extras.cloud) throw new Error("Cloud providers are not available.");
    return extras.cloud.createAndOpen(CloudCreateInput.parse(input));
  });
  ipcMain.handle("zli:machine:cloud:resume", (_event, input) => {
    if (!extras.cloud) throw new Error("Cloud providers are not available.");
    return extras.cloud.resumeAndOpen(CloudSandboxActionInput.parse(input));
  });
  ipcMain.handle("zli:machine:cloud:pause", (_event, input) => {
    if (!extras.cloud) throw new Error("Cloud providers are not available.");
    return extras.cloud.pauseSandbox(CloudSandboxActionInput.parse(input));
  });
  ipcMain.handle("zli:machine:cloud:stop", (_event, input) => {
    if (!extras.cloud) throw new Error("Cloud providers are not available.");
    return extras.cloud.stopSandbox(CloudSandboxActionInput.parse(input));
  });
  ipcMain.handle("zli:machine:cloud:delete", (_event, input) => {
    if (!extras.cloud) throw new Error("Cloud providers are not available.");
    return extras.cloud.deleteSandbox(CloudSandboxActionInput.parse(input));
  });
  const { moves } = extras;
  if (moves) {
    // Held here because each machine's page keeps its own storage, and switching replaces the page.
    let arrival: MoveArrival | undefined;
    ipcMain.handle("zli:machine:move:open", (event, input) => {
      if (!isMainWindow(event.sender)) throw new Error("Only the main window switches machines.");
      const { epoch, ...next } = MoveOpenInput.parse(input);
      const view = machines.switchTo(next.machineId, epoch);
      arrival = next;
      return view;
    });
    ipcMain.handle("zli:machine:move:arrival", (event) => {
      if (!isMainWindow(event.sender) || arrival?.machineId !== machines.activeId()) return undefined;
      const taken = arrival;
      arrival = undefined;
      return taken;
    });
    ipcMain.handle("zli:machine:move:list", () => moves.list());
    ipcMain.handle("zli:machine:move:check", (_event, input) => moves.check(MoveRoute.parse(input)));
    ipcMain.handle("zli:machine:move:start", (_event, input) => moves.start(MoveStart.parse(input)));
    ipcMain.handle("zli:machine:move:cancel", (_event, input) => moves.cancel(MoveIdInput.parse(input).moveId));
    ipcMain.handle("zli:machine:move:dismiss", (_event, input) => moves.dismiss(MoveIdInput.parse(input).moveId));
    ipcMain.handle("zli:machine:move:retry", () => moves.recover());
    ipcMain.handle("zli:machine:move:find", (_event, input) => {
      const { moveId, on } = MoveFindInput.parse(input);
      return moves.find(moveId, on);
    });
  }
  ipcMain.handle("zli:machine:peer:host:status", () => {
    if (!extras.peerHost) throw new Error("Desktop sharing is not available.");
    return extras.peerHost.status();
  });
  ipcMain.handle("zli:machine:peer:host:set-enabled", (_event, input) => {
    if (!extras.peerHost) throw new Error("Desktop sharing is not available.");
    return extras.peerHost.setEnabled(PeerEnabledInput.parse(input).enabled);
  });
  ipcMain.handle("zli:machine:peer:host:set-relay", (_event, input) => {
    if (!extras.peerHost) throw new Error("Desktop sharing is not available.");
    return extras.peerHost.setRelayUrl(PeerRelayConfigInput.parse(input).relayUrl);
  });
  ipcMain.handle("zli:machine:peer:host:create-invite", () => {
    if (!extras.peerHost) throw new Error("Desktop sharing is not available.");
    return extras.peerHost.createInvite();
  });
  ipcMain.handle("zli:machine:peer:host:cancel-invite", () => {
    if (!extras.peerHost) throw new Error("Desktop sharing is not available.");
    return extras.peerHost.cancelInvite();
  });
  ipcMain.handle("zli:machine:peer:host:approve", (_event, input) => {
    if (!extras.peerHost) throw new Error("Desktop sharing is not available.");
    const parsed = PeerApproveInput.parse(input);
    return extras.peerHost.approve(parsed.requestId, parsed.grant);
  });
  ipcMain.handle("zli:machine:peer:host:reject", (_event, input) => {
    if (!extras.peerHost) throw new Error("Desktop sharing is not available.");
    const parsed = PeerRequestIdInput.parse(input);
    return extras.peerHost.reject(parsed.requestId, parsed.reason);
  });
  ipcMain.handle("zli:machine:peer:host:update-grant", (_event, input) => {
    if (!extras.peerHost) throw new Error("Desktop sharing is not available.");
    const parsed = PeerUpdateGrantInput.parse(input);
    return extras.peerHost.updateGrant(parsed.peerId, parsed.grant);
  });
  ipcMain.handle("zli:machine:peer:host:revoke", (_event, input) => {
    if (!extras.peerHost) throw new Error("Desktop sharing is not available.");
    return extras.peerHost.revoke(PeerIdInput.parse(input).peerId);
  });
  ipcMain.handle("zli:machine:peer:preview-invite", (_event, input) => {
    if (!extras.peerClient) throw new Error("Desktop peer joining is not available.");
    return extras.peerClient.previewInvite(PeerInvitePreviewInput.parse(input).inviteCode);
  });
  ipcMain.handle("zli:machine:peer:join", (_event, input) => {
    if (!extras.peerClient) throw new Error("Desktop peer joining is not available.");
    return extras.peerClient.join(PeerJoinInput.parse(input));
  });
}
