import { canStop, mayBeServing, type RunningEntry, runningEntries, stopCommandFor } from "@zli-v2/client-runtime";
import {
  type AgentServersResult,
  type RuntimeProjection,
  type ThreadProjection,
  worktreeDevServers,
} from "@zli-v2/contracts";
import { useEffect, useState } from "react";
import { StyleSheet, Text, View } from "react-native";

import { useLink, useMachine } from "../LinkContext.js";
import { sendCommand } from "../lib/launch.js";
import { activitiesOf } from "../lib/listIndex.js";
import { useNavigation } from "../navigation.js";
import { mono, radius, space, TAP, type, usePalette } from "../theme.js";
import { Button, Sheet, StatusDot, Tappable } from "../ui/components.js";
import { Icon } from "../ui/Icon.js";

/** The agent's own servers are found by looking at the desktop's processes, so they are asked for, not pushed. */
const POLL_MS = 5_000;
const NOTHING: AgentServersResult = { servers: [] };

/** The servers, apps and long commands a chat has running on the desktop right now. */
export function useRunning(
  projection: RuntimeProjection | undefined,
  thread: ThreadProjection | undefined,
  chain: string,
  online: boolean,
): readonly RunningEntry[] {
  const link = useLink();
  // Another machine does not let a phone look at or stop what its chats started.
  const elsewhere = useMachine() !== undefined;
  const [found, setFound] = useState<AgentServersResult>(NOTHING);
  const threadIds = chain.split(" ").slice(-20);
  const activities = threadIds.flatMap((threadId) => activitiesOf(projection?.activities, threadId));
  const signal = activities.filter(mayBeServing).at(-1)?.activityId;
  const status = thread?.status;
  const live = status === "working" || status === "starting" || status === "waiting";

  useEffect(() => {
    if (!signal || !online || elsewhere) return setFound(NOTHING);
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = async () => {
      const response = await link
        .command({ type: "devserver.agentServers", threadIds: chain.split(" ").slice(-20) })
        .catch(() => undefined);
      if (!current) return;
      const next = response?.accepted ? (response.result as AgentServersResult) : NOTHING;
      setFound((before) => (JSON.stringify(before) === JSON.stringify(next) ? before : next));
      const running = next.servers.length > 0 || (next.background?.length ?? 0) > 0;
      if (response?.accepted && (running || live)) timer = setTimeout(() => void check(), POLL_MS);
    };
    void check();
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [link, chain, signal, online, live, elsewhere]);

  if (!projection || !thread || elsewhere) return [];
  return runningEntries({
    devServers: worktreeDevServers(projection.devServers ?? [], thread.worktreeId),
    terminals: projection.terminals,
    agentServers: found.servers,
    background: found.background,
    activities,
    threadIds,
    threadStatus: status,
    now: Date.now(),
  });
}

/** How many things run, on one line above the composer. A tap lists them with Stop and Open. */
export function RunningCard({
  entries,
  thread,
  online,
}: {
  entries: readonly RunningEntry[];
  thread: ThreadProjection;
  online: boolean;
}) {
  const palette = usePalette();
  const [open, setOpen] = useState(false);
  const first = entries[0];
  if (!first && !open) return null;
  return (
    <>
      {first ? (
        <Tappable
          accessibilityRole="button"
          accessibilityLabel={`${entries.length} running, ${first.name}`}
          accessibilityHint="Lists what runs on the desktop, to open or stop it"
          onPress={() => setOpen(true)}
          focusRadius={radius.island}
          style={({ pressed }) => [
            local.card,
            { backgroundColor: pressed ? palette.raised : palette.surface, borderColor: palette.border },
          ]}
        >
          <StatusDot tone="green" />
          <Text style={[local.count, { color: palette.muted }]}>{`${entries.length} running`}</Text>
          <Text style={[local.name, { color: palette.text }]} numberOfLines={1}>
            {first.name}
          </Text>
          <Icon name="chevronUp" size={15} color={palette.dim} />
        </Tappable>
      ) : null}
      <Sheet visible={open} title="Running on the desktop" onClose={() => setOpen(false)}>
        {first ? (
          entries.map((entry) => (
            <Entry key={entry.id} entry={entry} thread={thread} online={online} close={() => setOpen(false)} />
          ))
        ) : (
          <Text style={[local.none, { color: palette.muted }]}>Nothing is running now.</Text>
        )}
      </Sheet>
    </>
  );
}

function Entry({
  entry,
  thread,
  online,
  close,
}: {
  entry: RunningEntry;
  thread: ThreadProjection;
  online: boolean;
  close: () => void;
}) {
  const link = useLink();
  const navigation = useNavigation();
  const palette = usePalette();
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string>();
  const { url } = entry;
  const stop = async () => {
    const command = stopCommandFor(entry);
    if (!command) return;
    setStopping(true);
    setError(undefined);
    const outcome = await sendCommand(link, command, "It could not be stopped.");
    // The entry leaves the list once the desktop sees it end.
    if (outcome.ok) return;
    setStopping(false);
    setError(outcome.error);
  };
  return (
    <View style={local.entry}>
      <View style={local.entryHead}>
        <Icon name={entry.icon} size={18} color={palette.muted} />
        <View style={local.entryText}>
          <Text style={[local.entryName, { color: palette.text }]} numberOfLines={2}>
            {entry.name}
          </Text>
          {entry.detail ? (
            <Text style={[local.detail, { color: palette.muted }]} numberOfLines={1}>
              {entry.detail}
            </Text>
          ) : null}
          {error ? <Text style={[local.detail, { color: palette.tones.red.ink }]}>{error}</Text> : null}
        </View>
      </View>
      <View style={local.actions}>
        {url ? (
          <Button
            label="Open"
            disabled={!online}
            onPress={() => {
              close();
              navigation.push({
                name: "localPreview",
                url,
                worktreeId: thread.worktreeId,
                threadId: thread.threadId,
              });
            }}
          />
        ) : null}
        {canStop(entry) ? (
          <Button label="Stop" busy={stopping} busyLabel="Stopping" disabled={!online} onPress={() => void stop()} />
        ) : null}
      </View>
    </View>
  );
}

const local = StyleSheet.create({
  card: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    minHeight: TAP,
    paddingHorizontal: space.md,
    borderRadius: radius.island,
    borderWidth: StyleSheet.hairlineWidth,
  },
  count: { ...type.meta, fontWeight: "600", fontVariant: ["tabular-nums"] },
  name: { ...type.meta, fontFamily: mono, flex: 1, minWidth: 0 },
  none: { ...type.footnote, paddingHorizontal: space.md, paddingVertical: space.md },
  entry: { gap: space.sm, paddingHorizontal: space.md, paddingVertical: space.sm },
  entryHead: { flexDirection: "row", gap: space.md },
  entryText: { flex: 1, minWidth: 0, gap: 1 },
  entryName: { ...type.footnote, fontFamily: mono },
  detail: { ...type.meta },
  actions: { flexDirection: "row", gap: space.sm, paddingLeft: 18 + space.md },
});
