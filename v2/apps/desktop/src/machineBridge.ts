import {
  CloudCreateInput,
  CloudKeyInput,
  CloudProviderId,
  CloudProviderStatus,
  CloudSandboxActionInput,
  CloudSandboxInfo,
  FolderCheck,
  FolderProgress,
  type FolderRoute,
  type FolderSend,
  HostKeyScan,
  type MachineChat,
  type MachineChats,
  type MachineIdentity,
  MachineView,
  MoveArrival,
  MoveCheck,
  NearbyComputer,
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
  RemotePort,
  RemotePreviewOpened,
  type RemotePreviewPage,
  type RpcResponse,
  type SandboxAgent,
  SandboxConnections,
  type SandboxCopy,
  SandboxPlan,
  type SandboxPlanSave,
  SandboxSetup,
  type SandboxSetupSave,
  type SandboxSignInSave,
  SandboxStart,
  type SandboxStartInput,
  SandboxStatus,
  SshDiscoveredHost,
  ThreadId,
  WorktreeId,
} from "@zli-v2/contracts";
import * as z from "zod";

const CloudActionResult = z.object({
  sandbox: CloudSandboxInfo,
  view: MachineView,
  connected: z.boolean().optional(),
  note: z.string().optional(),
  problem: z.string().optional(),
});

const PeerJoinResult = z.object({
  machineId: RemoteMachineId,
  view: MachineView,
});

const PeerJoinStateEvent = z.object({
  state: z.enum(["connecting", "code", "pending", "approved", "failed"]),
  message: z.string(),
  code: z.string().optional(),
});

import type { PreloadIpc } from "./mobile/dev/preloadIpc.js";

/** What the page can do with machines. Every call runs in the main process, which asks before acting on a host. */
export type MachineFramesApi = {
  /**
   * Builds what a framed machine's page runs on: the machine's identity and a bridge with a runtime scoped to
   * it. The parent page calls this before the frame loads, then hands the bridge to the frame's page.
   */
  bridge(machineId: string): { identity: MachineIdentity; bridge: unknown };
  /** Fires when a page of this window asks to show a machine beside this computer's chats. */
  onShow(listener: (show: { machineId: string; arrival?: MoveArrival }) => void): () => void;
  /** Shows a machine beside this computer's chats, with what its page opens first. */
  show(machineId: string, arrival?: MoveArrival): Promise<MachineView>;
  /** Says which machine is in front, so a notification about a chat in view is skipped. None is this computer. */
  front(machineId: string | undefined): Promise<void>;
  /** Drops what a framed machine's page listened to, once its frame is gone. */
  release(machineId: string): void;
  /** A machine's chats for the sidebar, newest first. Changes follow through `onChats`. */
  chats(machineId: string): Promise<MachineChat[]>;
  onChats(listener: (list: MachineChats) => void): () => void;
  /** Asks a connected machine something for the sidebar, such as a branch's pull request, without opening it. */
  dispatch(machineId: string, request: unknown): Promise<RpcResponse>;
};

export function createMachineApi(rawIpc: PreloadIpc, identity: MachineIdentity, frames?: MachineFramesApi) {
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
      checkFolder: async (route: FolderRoute) =>
        FolderCheck.parse(await ipc.invoke("zli:machine:move:check-folder", route)),
      /** Undefined when the person said no to sending to this machine. */
      sendFolder: async (input: FolderSend) =>
        z
          .object({ worktreeId: WorktreeId })
          .optional()
          .parse(await ipc.invoke("zli:machine:move:send-folder", input)),
      cancelFolder: async (moveId: string) => {
        await ipc.invoke("zli:machine:move:cancel-folder", { moveId });
      },
      onFolder: (listener: (progress: FolderProgress) => void) =>
        ipc.on("zli:machine:folder", (_event, value) => {
          const parsed = FolderProgress.safeParse(value);
          if (parsed.success) listener(parsed.data);
        }),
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
      /** Something this page was opened to show, oldest first, and nothing once all were given. */
      arrival: async () =>
        MoveArrival.optional().parse(
          await ipc.invoke("zli:machineframe:take-arrival", { machineId: identity.machineId }),
        ),
      /** Says a draft is in its message box here. Until then, closing this page keeps the draft for the next one. */
      arrived: async (show: MoveArrival["show"]) => {
        await ipc.invoke("zli:machineframe:arrived", { machineId: identity.machineId, show });
      },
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
      /** Other computers on this network that run ZLI with sharing on. Takes about a second. */
      nearby: async () => NearbyComputer.array().parse(await ipc.invoke("zli:machine:peer:nearby")),
      /** Asks one of them to let this computer in. `onJoinState` brings the code to compare. */
      ask: async (key: string) => PeerJoinResult.parse(await ipc.invoke("zli:machine:peer:ask", { key })),
      answerCode: async (same: boolean) => {
        await ipc.invoke("zli:machine:peer:answer-code", { same });
      },
      onJoinState: (listener: (event: z.infer<typeof PeerJoinStateEvent>) => void) =>
        ipc.on("zli:machine:peer:join-state", (_event, value) => {
          const parsed = PeerJoinStateEvent.safeParse(value);
          if (parsed.success) listener(parsed.data);
        }),
    },
    /** Saved setups by repository, and running one on a machine. */
    setup: {
      list: async () => SandboxSetup.array().parse(await ipc.invoke("zli:machine:setup:list")),
      save: async (input: SandboxSetupSave) => SandboxSetup.parse(await ipc.invoke("zli:machine:setup:save", input)),
      remove: async (repo: string) => {
        await ipc.invoke("zli:machine:setup:remove", { repo });
      },
      status: async (machineId: string) =>
        SandboxStatus.parse(await ipc.invoke("zli:machine:setup:status", { machineId })),
      onChange: (listener: (status: SandboxStatus) => void) =>
        ipc.on("zli:machine:setup:changed", (_event, value) => {
          const parsed = SandboxStatus.safeParse(value);
          if (parsed.success) listener(parsed.data);
        }),
      want: async (machineId: string, wanted: boolean) => {
        await ipc.invoke("zli:machine:setup:want", { machineId, wanted });
      },
      /** Settles once the setup ended, well or not; `onChange` tells how it goes. */
      apply: async (machineId: string, repo: string, options: { anyWebsite?: boolean } = {}) =>
        SandboxStatus.parse(await ipc.invoke("zli:machine:setup:apply", { machineId, repo, ...options })),
    },
    /** New chats on a sandbox that does not exist yet, and what is saved once for all of them. */
    sandbox: {
      connections: async () => SandboxConnections.parse(await ipc.invoke("zli:machine:sandbox:connections")),
      setProvider: async (provider: CloudProviderId) =>
        SandboxConnections.parse(await ipc.invoke("zli:machine:sandbox:set-provider", { provider })),
      saveSignIn: async (input: SandboxSignInSave) =>
        SandboxConnections.parse(await ipc.invoke("zli:machine:sandbox:save-sign-in", input)),
      removeSignIn: async (agent: SandboxAgent) =>
        SandboxConnections.parse(await ipc.invoke("zli:machine:sandbox:remove-sign-in", { agent })),
      /** Without a token the saved one is removed. */
      saveGitHub: async (token?: string) =>
        SandboxConnections.parse(await ipc.invoke("zli:machine:sandbox:save-github", token ? { token } : {})),
      setKeepCopies: async (keepCopies: boolean) =>
        SandboxConnections.parse(await ipc.invoke("zli:machine:sandbox:keep-copies", { keepCopies })),
      /** Deletes the copy at the service too. */
      deleteCopy: async (copy: Pick<SandboxCopy, "provider" | "copyId">) =>
        SandboxConnections.parse(await ipc.invoke("zli:machine:sandbox:delete-copy", copy)),
      plan: async (worktreeId: string) =>
        SandboxPlan.parse(await ipc.invoke("zli:machine:sandbox:plan", { worktreeId })),
      savePlan: async (input: SandboxPlanSave) =>
        SandboxPlan.parse(await ipc.invoke("zli:machine:sandbox:save-plan", input)),
      list: async () => SandboxStart.array().parse(await ipc.invoke("zli:machine:sandbox:list")),
      onChange: (listener: (starts: SandboxStart[]) => void) =>
        ipc.on("zli:machine:sandbox:changed", (_event, value) => {
          const parsed = SandboxStart.array().safeParse(value);
          if (parsed.success) listener(parsed.data);
        }),
      /** Settles once it is on its way; `onChange` tells how it goes. */
      start: async (input: SandboxStartInput) =>
        SandboxStart.parse(await ipc.invoke("zli:machine:sandbox:start", input)),
      cancel: async (startId: string) => {
        await ipc.invoke("zli:machine:sandbox:cancel", { startId });
      },
      retry: async (startId: string, options: { skipSetup?: boolean } = {}) => {
        await ipc.invoke("zli:machine:sandbox:retry", { startId, ...options });
      },
      dismiss: async (startId: string) => {
        await ipc.invoke("zli:machine:sandbox:dismiss", { startId });
      },
      /** The message as it was typed. */
      text: async (startId: string) =>
        z
          .string()
          .optional()
          .parse(await ipc.invoke("zli:machine:sandbox:text", { startId })),
      /** Shows the sandbox beside this computer's chats. */
      open: async (startId: string) => {
        await ipc.invoke("zli:machine:sandbox:open", { startId });
      },
    },
    /** Apps running on a machine, opened on this computer over SSH. */
    preview: {
      ports: async (machineId: string) =>
        RemotePort.array().parse(await ipc.invoke("zli:machine:preview:ports", { machineId })),
      open: async (machineId: string, port: number) =>
        RemotePreviewOpened.parse(await ipc.invoke("zli:machine:preview:open", { machineId, port })),
      show: async (machineId: string, preview: RemotePreviewPage | undefined) => {
        await ipc.invoke("zli:machine:preview:show", { machineId, ...(preview ? { preview } : {}) });
      },
      reload: async (machineId: string) => {
        await ipc.invoke("zli:machine:preview:reload", { machineId });
      },
      openExternal: async (url: string) => {
        await ipc.invoke("zli:machine:preview:external", { url });
      },
    },
    /** The chats this machine's page has on screen. */
    setViewing: async (sessionIds: readonly string[]) => {
      if (identity.kind === "local") return;
      await ipc.invoke("zli:machineframe:viewing", { machineId: identity.machineId, sessionIds });
    },
    unsupported: REMOTE_UNSUPPORTED,
    ...(frames ? { frames } : {}),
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
