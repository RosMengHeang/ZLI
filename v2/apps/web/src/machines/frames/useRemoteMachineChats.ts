import type { MachineChat, MachineSummary } from "@zli-v2/contracts";
import { useEffect, useMemo, useState } from "react";

import type { MachineBridge } from "../../runtime/bridge.js";
import { type FrameFocus, onFrameFocus } from "../../runtime/frameMode.js";
import { useMachineView } from "../useMachineView.js";

export type RemoteChatEntry = {
  machine: MachineSummary;
  chat: MachineChat;
};

export type RemoteMachineChatsState = {
  remotes: readonly MachineSummary[];
  chatsByMachine: ReadonlyMap<string, readonly MachineChat[]>;
  remoteChats: readonly RemoteChatEntry[];
  focus: FrameFocus | undefined;
};

export const isRemoteWorking = (chat: Pick<MachineChat, "status">): boolean =>
  chat.status === "working" || chat.status === "starting";

/** Every other machine and, once it is connected, its chats as they change. */
export function useRemoteMachineChats(machine: MachineBridge | undefined): RemoteMachineChatsState {
  const view = useMachineView(machine);
  const frames = machine?.frames;
  const [focus, setFocus] = useState<FrameFocus>();
  const [chatsByMachine, setChatsByMachine] = useState<ReadonlyMap<string, readonly MachineChat[]>>(() => new Map());

  useEffect(() => onFrameFocus(setFocus), []);

  const remotes = useMemo(
    () => (frames ? (view?.machines.filter((entry) => entry.kind !== "local") ?? []) : []),
    [frames, view],
  );

  const connectedKey = remotes
    .filter((entry) => entry.link === "connected")
    .map((entry) => entry.machineId)
    .join(",");

  useEffect(() => {
    if (!frames) return;
    const connectedIds = connectedKey ? connectedKey.split(",") : [];
    const connectedSet = new Set(connectedIds);
    // Drop cached chats for machines that disconnected or were removed.
    setChatsByMachine((current) => {
      let changed = false;
      const next = new Map<string, readonly MachineChat[]>();
      for (const [id, list] of current) {
        if (connectedSet.has(id)) next.set(id, list);
        else changed = true;
      }
      return changed ? next : current;
    });
    if (connectedIds.length === 0) return;

    let live = true;
    const off = frames.onChats((list) => {
      if (!live || !connectedSet.has(list.machineId)) return;
      setChatsByMachine((current) => {
        const next = new Map(current);
        next.set(list.machineId, list.chats);
        return next;
      });
    });

    for (const machineId of connectedIds) {
      void frames.chats(machineId).then(
        (list) => {
          if (!live) return;
          setChatsByMachine((current) => {
            const next = new Map(current);
            next.set(machineId, list);
            return next;
          });
        },
        () => undefined,
      );
    }

    return () => {
      live = false;
      off();
    };
  }, [frames, connectedKey]);

  const remoteChats = useMemo(() => {
    const entries: RemoteChatEntry[] = [];
    for (const entry of remotes) {
      if (entry.link !== "connected") continue;
      for (const chat of chatsByMachine.get(entry.machineId) ?? []) {
        entries.push({ machine: entry, chat });
      }
    }
    return entries;
  }, [remotes, chatsByMachine]);

  return { remotes, chatsByMachine, remoteChats, focus };
}
