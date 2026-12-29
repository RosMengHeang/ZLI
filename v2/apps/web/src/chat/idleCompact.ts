import { useEffect } from "react";

import { makeCommandId } from "../runtime/commandId.js";
import { useRuntime, useRuntimeConnected } from "../runtime/RuntimeProvider.js";
import { useAppSettings } from "../settings/appSettings.js";

/** Chats the sidebar shows as Done, kept here so the runtime still hears of them while the sidebar is closed. */
const DONE_KEY = "zli.idleCompact.done";
const listeners = new Set<() => void>();

function readDone(): string {
  try {
    return window.localStorage.getItem(DONE_KEY) ?? "";
  } catch {
    return "";
  }
}

export function reportDoneChats(threadIds: readonly string[]): void {
  const done = [...threadIds].sort().join(" ");
  if (done === readDone()) return;
  try {
    window.localStorage.setItem(DONE_KEY, done);
  } catch {
    // Storage can be full or blocked; the runtime keeps the last list it was given.
  }
  for (const listener of listeners) listener();
}

/**
 * Tells the runtime whether to compact long chats while the person is away, and which chats they are done with.
 * The runtime does the waiting, so it works for chats that are not open, and hears it again after it restarts.
 */
export function useIdleCompactPlan(): void {
  const { dispatch } = useRuntime();
  const connected = useRuntimeConnected();
  const { enabled } = useAppSettings().autoCompact;
  useEffect(() => {
    if (!connected) return;
    const sendPlan = () => {
      const skip = readDone().split(" ").filter(Boolean);
      const command = { type: "agentSettings.idleCompact", plan: { enabled, skip } };
      // Refused by a machine that runs an older ZLI: the chip beside Send still compacts there.
      void dispatch({ protocolVersion: 1, commandId: makeCommandId(), command }).catch(() => undefined);
    };
    sendPlan();
    listeners.add(sendPlan);
    return () => {
      listeners.delete(sendPlan);
    };
  }, [connected, enabled, dispatch]);
}
