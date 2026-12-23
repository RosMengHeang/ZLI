import {
  CloudCreateInput,
  CloudKeyInput,
  CloudProviderId,
  CloudProviderStatus,
  CloudSandboxActionInput,
  CloudSandboxInfo,
  HostKeyScan,
  type MachineIdentity,
  MachineView,
  MoveArrival,
  MoveCheck,
  MoveProgress,
  type MoveRoute,
  type MoveStart,
  PeerApproveInput,
  PeerHostStatus,
  PeerInvitePreview,
  PeerJoinInput,
  PeerRelayConfigInput,
  PeerUpdateGrantInput,
  REMOTE_UNSUPPORTED,
  RemoteMachineId,
  RemoteMachineInput,
  SshDiscoveredHost,
  ThreadId,
} from "@zli-v2/contracts";
import * as z from "zod";

const CloudActionResult = z.object({
  sandbox: CloudSandboxInfo,
  view: MachineView,
  connected: z.boolean().optional(),
  note: z.string().optional(),
});

const PeerJoinResult = z.object({
  machineId: RemoteMachineId,
  view: MachineView,
});

const PeerJoinStateEvent = z.object({
  state: z.enum(["connecting", "pending", "approved", "failed"]),
  message: z.string(),
});

import type { PreloadIpc } from "./mobile/dev/preloadIpc.js";

/** What the page can do with machines. Every call runs in the main process, which asks before acting on a host. */
export function createMachineApi(rawIpc: PreloadIpc, identity: MachineIdentity) {
  const ipc: PreloadIpc = {
    ...rawIpc,
    // Electron puts "Error invoking remote method …" before every message; people should read only the message.
    invoke: async (...args: Parameters<PreloadIpc["invoke"]>) => {
      try {
        return await rawIpc.invoke(...args);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(message.replace(/^Error invoking remote method '[^']*': (?:[A-Za-z]*Error: )?/u, ""));
      }
    },
  };
  const view = async (value: unknown) => MachineView.parse(value);
  return {
    /** The machine this page was loaded for. It never changes: switching reloads the page. */
    current: (): MachineIdentity => identity,
    view: async () => view(await ipc.invoke("zli:machine:view")),
    onView: (listener: (view: MachineView) => void) =>
      ipc.on("zli:machine:view", (_event, value) => {
        const parsed = MachineView.safeParse(value);
        if (parsed.success) listener(parsed.data);
      }),
    add: async (input: { host: string; label?: string; launcher?: string }) =>
      view(await ipc.invoke("zli:machine:add", RemoteMachineInput.parse(input))),
    remove: async (machineId: string) => view(await ipc.invoke("zli:machine:remove", { machineId })),
    connect: async (machineId: string) => view(await ipc.invoke("zli:machine:connect", { machineId })),
    disconnect: async (machineId: string) => view(await ipc.invoke("zli:machine:disconnect", { machineId })),
    start: async (machineId: string) => view(await ipc.invoke("zli:machine:start", { machineId })),
    stop: async (machineId: string) => view(await ipc.invoke("zli:machine:stop", { machineId })),
    /** Shows another machine. The window reloads once the main process switches. */
    switchTo: async (machineId: string) =>
      view(await ipc.invoke("zli:machine:switch", { machineId, epoch: identity.epoch })),
    scanHostKey: async (host: string) => HostKeyScan.parse(await ipc.invoke("zli:machine:scan-host-key", { host })),
    trustHostKey: async (host: string, fingerprint: string) => {
      await ipc.invoke("zli:machine:trust-host-key", { host, fingerprint });
    },
    signIn: async (machineId: string, password: string) =>
      view(await ipc.invoke("zli:machine:sign-in", { machineId, password })),
    discoverSshHosts: async () => SshDiscoveredHost.array().parse(await ipc.invoke("zli:machine:discover-ssh-hosts")),
    cloud: {
      status: async (provider: CloudProviderId) =>
        CloudProviderStatus.parse(
          await ipc.invoke("zli:machine:cloud:status", { provider: CloudProviderId.parse(provider) }),
        ),
      saveKey: async (provider: CloudProviderId, apiKey: string) =>
        CloudProviderStatus.parse(
          await ipc.invoke("zli:machine:cloud:save-key", CloudKeyInput.parse({ provider, apiKey })),
        ),
      clearKey: async (provider: CloudProviderId) =>
        CloudProviderStatus.parse(
          await ipc.invoke("zli:machine:cloud:clear-key", { provider: CloudProviderId.parse(provider) }),
        ),
      list: async (provider: CloudProviderId) =>
        CloudSandboxInfo.array().parse(
          await ipc.invoke("zli:machine:cloud:list", { provider: CloudProviderId.parse(provider) }),
        ),
      create: async (input: CloudCreateInput) =>
        CloudActionResult.parse(await ipc.invoke("zli:machine:cloud:create", CloudCreateInput.parse(input))),
      resume: async (input: CloudSandboxActionInput) =>
        CloudActionResult.parse(await ipc.invoke("zli:machine:cloud:resume", CloudSandboxActionInput.parse(input))),
      pause: async (input: CloudSandboxActionInput) =>
        CloudActionResult.parse(await ipc.invoke("zli:machine:cloud:pause", CloudSandboxActionInput.parse(input))),
      stop: async (input: CloudSandboxActionInput) =>
        CloudActionResult.parse(await ipc.invoke("zli:machine:cloud:stop", CloudSandboxActionInput.parse(input))),
      delete: async (input: CloudSandboxActionInput) =>
        view(await ipc.invoke("zli:machine:cloud:delete", CloudSandboxActionInput.parse(input))),
    },
    move: {
      list: async () => MoveProgress.array().parse(await ipc.invoke("zli:machine:move:list")),
      onChange: (listener: (moves: MoveProgress[]) => void) =>
        ipc.on("zli:machine:moves", (_event, value) => {
          const parsed = MoveProgress.array().safeParse(value);
          if (parsed.success) listener(parsed.data);
        }),
      check: async (route: MoveRoute) => MoveCheck.parse(await ipc.invoke("zli:machine:move:check", route)),
      /** Undefined when the person said no to sending to this machine. */
      start: async (input: MoveStart) =>
        MoveProgress.optional().parse(await ipc.invoke("zli:machine:move:start", input)),
      cancel: async (moveId: string) => {
        await ipc.invoke("zli:machine:move:cancel", { moveId });
      },
      dismiss: async (moveId: string) => {
        await ipc.invoke("zli:machine:move:dismiss", { moveId });
      },
      retry: async () => {
        await ipc.invoke("zli:machine:move:retry");
      },
      find: async (moveId: string, on: string) =>
        ThreadId.parse(await ipc.invoke("zli:machine:move:find", { moveId, on })),
      /** Switches the window to the machine and opens the chat or page there. The window reloads. */
      open: async (arrival: MoveArrival) =>
        view(await ipc.invoke("zli:machine:move:open", { ...arrival, epoch: identity.epoch })),
      /** What this page was switched here to show. Answered once. */
      arrival: async () => MoveArrival.optional().parse(await ipc.invoke("zli:machine:move:arrival")),
    },
    peer: {
      hostStatus: async () => PeerHostStatus.parse(await ipc.invoke("zli:machine:peer:host:status")),
      onHostStatus: (listener: (status: PeerHostStatus) => void) =>
        ipc.on("zli:machine:peer:host-status", (_event, value) => {
          const parsed = PeerHostStatus.safeParse(value);
          if (parsed.success) listener(parsed.data);
        }),
      setEnabled: async (enabled: boolean) =>
        PeerHostStatus.parse(await ipc.invoke("zli:machine:peer:host:set-enabled", { enabled: enabled === true })),
      setRelayUrl: async (relayUrl: string | null) =>
        PeerHostStatus.parse(
          await ipc.invoke("zli:machine:peer:host:set-relay", PeerRelayConfigInput.parse({ relayUrl })),
        ),
      createInvite: async () => PeerHostStatus.parse(await ipc.invoke("zli:machine:peer:host:create-invite")),
      cancelInvite: async () => PeerHostStatus.parse(await ipc.invoke("zli:machine:peer:host:cancel-invite")),
      approve: async (input: PeerApproveInput) =>
        PeerHostStatus.parse(await ipc.invoke("zli:machine:peer:host:approve", PeerApproveInput.parse(input))),
      reject: async (requestId: string, reason?: string) =>
        PeerHostStatus.parse(
          await ipc.invoke("zli:machine:peer:host:reject", { requestId, ...(reason ? { reason } : {}) }),
        ),
      updateGrant: async (input: PeerUpdateGrantInput) =>
        PeerHostStatus.parse(await ipc.invoke("zli:machine:peer:host:update-grant", PeerUpdateGrantInput.parse(input))),
      revoke: async (peerId: string) =>
        PeerHostStatus.parse(await ipc.invoke("zli:machine:peer:host:revoke", { peerId })),
      previewInvite: async (inviteCode: string) =>
        PeerInvitePreview.parse(await ipc.invoke("zli:machine:peer:preview-invite", { inviteCode })),
      join: async (input: PeerJoinInput) =>
        PeerJoinResult.parse(await ipc.invoke("zli:machine:peer:join", PeerJoinInput.parse(input))),
      onJoinState: (listener: (event: z.infer<typeof PeerJoinStateEvent>) => void) =>
        ipc.on("zli:machine:peer:join-state", (_event, value) => {
          const parsed = PeerJoinStateEvent.safeParse(value);
          if (parsed.success) listener(parsed.data);
        }),
    },
    unsupported: REMOTE_UNSUPPORTED,
  };
}

function unavailable(feature: keyof typeof REMOTE_UNSUPPORTED): never {
  throw new Error(REMOTE_UNSUPPORTED[feature]);
}

/**
 * The bridge a page gets while it shows a remote machine. Features that act on this computer are removed, so
 * the window hides them instead of running them here with the host's paths; the browser, which the window
 * always has, refuses every action. The main process refuses the same channels again.
 */
export function remoteBridge<
  T extends {
    browser: Record<string, unknown>;
    dialog: Record<string, unknown>;
    notifications: Record<string, unknown>;
  },
>(bridge: T) {
  const {
    mobile: _mobile,
    openIn: _openIn,
    capture: _capture,
    scratch: _scratch,
    mobileAccess: _mobileAccess,
    agentReach: _agentReach,
    ...rest
  } = bridge as T & Record<string, unknown>;
  const browser = Object.fromEntries(
    Object.keys(bridge.browser).map((name) => [
      name,
      name === "hide" || name === "setBounds"
        ? async () => undefined
        : name === "onReveal"
          ? () => () => undefined
          : async () => unavailable("browser"),
    ]),
  );
  return {
    ...rest,
    browser,
    dialog: {
      ...bridge.dialog,
      // The window asks for a path on the host instead; a folder picked on this computer means nothing there.
      openProject: async () => undefined,
      openLegacySnapshot: async () => undefined,
      saveSupportBundle: async () => unavailable("support-bundle"),
    },
    notifications: {
      ...bridge.notifications,
      // Notifications name chats on this computer, which this page does not show.
      onActivate: () => () => undefined,
    },
  };
}
