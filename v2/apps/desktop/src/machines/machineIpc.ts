import {
  HostKeyTrustInput,
  MachineId,
  MachineSignInInput,
  REMOTE_UNSUPPORTED,
  RemoteMachineInput,
  SshHostAlias,
} from "@zli-v2/contracts";
import { z } from "zod";

import type { HostKeyTrust } from "./hostKeys.js";
import { MachineEpochError, type MachineSwitcher } from "./MachineSwitcher.js";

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

export function registerMachineIpc(
  ipcMain: IpcMainLike & { on(channel: string, listener: (event: IpcEvent & { returnValue: unknown }) => void): void },
  machines: MachineSwitcher,
  hostKeys: HostKeyTrust,
  isMainWindow: (sender: unknown) => boolean,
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
}
