import {
  HostKeyScan,
  type MachineIdentity,
  MachineView,
  REMOTE_UNSUPPORTED,
  RemoteMachineInput,
} from "@zli-v2/contracts";

import type { PreloadIpc } from "./mobile/dev/preloadIpc.js";

/** What the page can do with machines. Every call runs in the main process, which asks before acting on a host. */
export function createMachineApi(ipc: PreloadIpc, identity: MachineIdentity) {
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
