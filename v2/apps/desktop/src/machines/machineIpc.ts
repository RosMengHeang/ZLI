import {
  CloudCreateInput,
  CloudKeyInput,
  CloudProviderId,
  CloudSandboxActionInput,
  FolderRoute,
  FolderSend,
  HostKeyTrustInput,
  LOCAL_MACHINE_ID,
  MachineId,
  MachineSignInInput,
  MoveArrival,
  MoveId,
  MoveRoute,
  MoveStart,
  PeerApproveInput,
  PeerAskInput,
  PeerCodeAnswer,
  PeerJoinInput,
  PeerRelayConfigInput,
  PeerUpdateGrantInput,
  REMOTE_UNSUPPORTED,
  RemoteMachineInput,
  RemotePreviewOpenInput,
  RpcRequest,
  RemotePreviewPage,
  SandboxApplyInput,
  SandboxRepoInput,
  SandboxSetupSave,
  type NearbyComputer,
  type SshDiscoveredHost,
  SshHostAlias,
} from "@zli-v2/contracts";
import * as z from "zod";

import type { CloudMachineManager } from "./cloud/CloudMachineManager.js";
import { FrameArrivals } from "./frameArrivals.js";
import type { HostKeyTrust } from "./hostKeys.js";
import { MachineEpochError, type MachineSwitcher } from "./MachineSwitcher.js";
import type { MoveCoordinator } from "./move/MoveCoordinator.js";
import type { PeerClientManager } from "./peer/PeerClientManager.js";
import type { PeerHostManager } from "./peer/PeerHostManager.js";
import type { RemotePreviews } from "./sandbox/RemotePreviews.js";
import { registerSandboxIpc, type SandboxIpcDeps } from "./sandbox/sandboxIpc.js";
import type { SandboxSetups } from "./sandbox/SandboxSetups.js";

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
  nearby?: {
    /** Other computers on this network that share themselves. */
    find(): Promise<NearbyComputer[]>;
    ask(key: string): Promise<{ machineId: string; view: unknown }>;
    /** Keeps a computer the person disconnected from being connected again by itself. */
    wanted(machineId: string, wanted: boolean): void;
  };
  moves?: MoveCoordinator;
  setups?: SandboxSetups;
  sandbox?: SandboxIpcDeps;
  previews?: RemotePreviews;
  /** The page of a machine's app, drawn over the window by the main process. */
  previewView?: {
    show(machineId: string, preview: RemotePreviewPage | undefined): void;
    reload(machineId: string): void;
    openExternal(url: string): Promise<void>;
  };
};

const MoveOpenInput = MoveArrival.extend({ epoch: z.number().int().nonnegative().optional() });
const MoveIdInput = z.object({ moveId: MoveId });
const MoveFindInput = z.object({ moveId: MoveId, on: MachineId });
const FrameShowInput = z.object({ machineId: MachineId, arrival: MoveArrival.optional() });
const FrameMachineInput = z.object({ machineId: MachineId });
const FrameArrivedInput = MoveArrival;
const FrameTerminalInput = z.object({
  machineId: MachineId,
  terminalId: z.string().min(1).max(200),
  afterSequence: z.number().int().nonnegative().optional(),
});
const SetupWantInput = z.object({ machineId: MachineId, wanted: z.boolean() });
const PreviewShowInput = z.object({ machineId: MachineId, preview: RemotePreviewPage.optional() });
const FrameDispatchInput = z.object({ machineId: MachineId, request: RpcRequest });

function sendShow(event: IpcEvent, machineId: string, arrivals: FrameArrivals, arrival?: MoveArrival): void {
  const sender = event.sender as { send?(channel: string, value: unknown): void } | undefined;
  // This computer's page is the one that asked, so it gets its arrival in the message itself.
  if (arrival && machineId !== LOCAL_MACHINE_ID) arrivals.add(machineId, arrival);
  sender?.send?.("zli:machineframe:show", { machineId, ...(arrival ? { arrival } : {}) });
}

export function registerMachineIpc(
  ipcMain: IpcMainLike & {
    on(channel: string, listener: (event: IpcEvent & { returnValue: unknown }, input?: unknown) => void): void;
  },
  machines: MachineSwitcher,
  hostKeys: HostKeyTrust,
  isMainWindow: (sender: unknown) => boolean,
  extras: MachineIpcExtras = {},
): { arrive(machineId: MachineId, arrival: MoveArrival | undefined): void } {
  // Synchronous: the page reads its machine before any of its code runs.
  ipcMain.on("zli:machine:identity", (event) => {
    event.returnValue = machines.identify(isMainWindow(event.sender));
  });
  // Synchronous: the parent page builds a framed machine's bridge before the frame loads.
  ipcMain.on("zli:machineframe:identity", (event, input: unknown) => {
    const parsed = FrameMachineInput.safeParse(input);
    if (!parsed.success) {
      event.returnValue = undefined;
      return;
    }
    try {
      event.returnValue = machines.frameWatch(parsed.data.machineId);
    } catch {
      event.returnValue = undefined;
    }
  });
  const frameArrivals = new FrameArrivals();
  ipcMain.handle("zli:machine:view", () => machines.view());
  ipcMain.handle("zli:machine:unsupported", () => REMOTE_UNSUPPORTED);
  ipcMain.handle("zli:machine:add", (_event, input) => machines.add(RemoteMachineInput.parse(input)));
  ipcMain.handle("zli:machine:remove", (_event, input) => machines.remove(MachineIdInput.parse(input).machineId));
  ipcMain.handle("zli:machine:connect", (_event, input) => {
    const { machineId } = MachineIdInput.parse(input);
    extras.nearby?.wanted(machineId, true);
    return machines.connect(machineId);
  });
  ipcMain.handle("zli:machine:disconnect", (_event, input) => {
    const { machineId } = MachineIdInput.parse(input);
    extras.nearby?.wanted(machineId, false);
    return machines.disconnect(machineId);
  });
  ipcMain.handle("zli:machine:start", (_event, input) => machines.start(MachineIdInput.parse(input).machineId));
  ipcMain.handle("zli:machine:stop", (_event, input) => machines.stop(MachineIdInput.parse(input).machineId));
  ipcMain.handle("zli:machine:switch", (event, input) => {
    if (!isMainWindow(event.sender)) throw new Error("Only the main window switches machines.");
    const parsed = SwitchInput.parse(input);
    return machines.switchTo(parsed.machineId, parsed.epoch);
  });
  // A machine shown beside this computer's chats. Every channel names the machine, so the window never reloads.
  ipcMain.handle("zli:machineframe:show", (event, input) => {
    if (!isMainWindow(event.sender)) throw new Error("Only the main window shows a machine.");
    const parsed = FrameShowInput.parse(input);
    sendShow(event, parsed.machineId, frameArrivals, parsed.arrival);
    return machines.view();
  });
  ipcMain.handle("zli:machineframe:close", (_event, input) => {
    const { machineId } = FrameMachineInput.parse(input);
    machines.frameUnwatch(machineId);
    frameArrivals.pageClosed(machineId);
    extras.previewView?.show(machineId, undefined);
  });
  ipcMain.handle("zli:machineframe:dispatch", (_event, input) => {
    const parsed = FrameDispatchInput.parse(input);
    return machines.frameDispatch(parsed.machineId, parsed.request);
  });
  ipcMain.handle(
    "zli:machineframe:projection",
    (_event, input) => machines.frameProjection(FrameMachineInput.parse(input).machineId) ?? null,
  );
  ipcMain.handle("zli:machineframe:chats", (_event, input) => machines.chats(FrameMachineInput.parse(input).machineId));
  ipcMain.handle("zli:machineframe:connected", (_event, input) =>
    machines.frameConnected(FrameMachineInput.parse(input).machineId),
  );
  ipcMain.handle("zli:machineframe:terminal:attach", (_event, input) => {
    const parsed = FrameTerminalInput.parse(input);
    machines.frameAttachTerminal(parsed.machineId, parsed.terminalId, parsed.afterSequence ?? 0);
    return { accepted: true };
  });
  ipcMain.handle("zli:machineframe:take-arrival", (_event, input) => {
    return frameArrivals.take(FrameMachineInput.parse(input).machineId);
  });
  ipcMain.handle("zli:machineframe:arrived", (_event, input) => {
    const { machineId, show } = FrameArrivedInput.parse(input);
    frameArrivals.arrived(machineId, show);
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
  const { setups, previews, previewView } = extras;
  if (setups) {
    ipcMain.handle("zli:machine:setup:list", () => setups.list());
    ipcMain.handle("zli:machine:setup:save", (_event, input) => setups.save(SandboxSetupSave.parse(input)));
    ipcMain.handle("zli:machine:setup:remove", (_event, input) => setups.remove(SandboxRepoInput.parse(input).repo));
    ipcMain.handle("zli:machine:setup:status", (_event, input) => setups.status(MachineIdInput.parse(input).machineId));
    ipcMain.handle("zli:machine:setup:want", (_event, input) => {
      const { machineId, wanted } = SetupWantInput.parse(input);
      setups.want(machineId, wanted);
    });
    ipcMain.handle("zli:machine:setup:apply", (_event, input) => {
      const { machineId, repo, anyWebsite } = SandboxApplyInput.parse(input);
      return setups.apply(machineId, repo, { anyWebsite: anyWebsite === true });
    });
  }
  if (extras.sandbox) {
    registerSandboxIpc(
      (channel, handler) => ipcMain.handle(channel, handler),
      extras.sandbox,
      (event, arrival) => sendShow(event, arrival.machineId, frameArrivals, arrival),
    );
  }
  if (previews && previewView) {
    ipcMain.handle("zli:machine:preview:ports", (_event, input) =>
      previews.ports(MachineIdInput.parse(input).machineId),
    );
    ipcMain.handle("zli:machine:preview:open", (_event, input) => {
      const { machineId, port } = RemotePreviewOpenInput.parse(input);
      return previews.open(machineId, port);
    });
    ipcMain.handle("zli:machine:preview:show", (_event, input) => {
      const { machineId, preview } = PreviewShowInput.parse(input);
      previewView.show(machineId, preview);
    });
    ipcMain.handle("zli:machine:preview:reload", (_event, input) =>
      previewView.reload(MachineIdInput.parse(input).machineId),
    );
    ipcMain.handle("zli:machine:preview:external", (_event, input) =>
      previewView.openExternal(RemotePreviewPage.shape.url.parse((input as { url?: unknown } | undefined)?.url)),
    );
  }
  const { moves } = extras;
  if (moves) {
    ipcMain.handle("zli:machine:move:open", (event, input) => {
      if (!isMainWindow(event.sender)) throw new Error("Only the main window opens a machine.");
      const { epoch: _epoch, ...arrival } = MoveOpenInput.parse(input);
      // The machine opens beside this computer's chats; its page takes the arrival when it loads.
      sendShow(event, arrival.machineId, frameArrivals, arrival);
      return machines.view();
    });
    ipcMain.handle("zli:machine:move:list", () => moves.list());
    ipcMain.handle("zli:machine:move:check", (_event, input) => moves.check(MoveRoute.parse(input)));
    ipcMain.handle("zli:machine:move:start", (_event, input) => moves.start(MoveStart.parse(input)));
    ipcMain.handle("zli:machine:move:check-folder", (_event, input) => moves.checkFolder(FolderRoute.parse(input)));
    ipcMain.handle("zli:machine:move:send-folder", (_event, input) => moves.sendFolder(FolderSend.parse(input)));
    ipcMain.handle("zli:machine:move:cancel-folder", (_event, input) =>
      moves.cancelFolder(MoveIdInput.parse(input).moveId),
    );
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
  const { nearby, peerClient } = extras;
  if (nearby && peerClient) {
    ipcMain.handle("zli:machine:peer:nearby", () => nearby.find());
    ipcMain.handle("zli:machine:peer:ask", (_event, input) => nearby.ask(PeerAskInput.parse(input).key));
    ipcMain.handle("zli:machine:peer:answer-code", (_event, input) =>
      peerClient.answerCode(PeerCodeAnswer.parse(input).same),
    );
  }
  return {
    arrive: (machineId, arrival) => {
      if (arrival) frameArrivals.add(machineId, arrival);
      else frameArrivals.forget(machineId);
    },
  };
}
