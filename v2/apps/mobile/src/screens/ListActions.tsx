import type { TerminalProjection, ThreadProjection } from "@zli-v2/contracts";
import { AgentName, MAX_AGENT_NAME_LENGTH } from "@zli-v2/contracts";
import { Fragment, type ReactNode, useState } from "react";
import { Alert, Platform, StyleSheet, Text, View } from "react-native";

import { useLink, useMachine } from "../LinkContext.js";
import { sendCommand } from "../lib/launch.js";
import { usePrefs } from "../PrefsContext.js";
import { radius, space, type, usePalette } from "../theme.js";
import { Button, Field, Sheet, SheetOption, type SwipeAction, Tappable } from "../ui/components.js";
import { Icon } from "../ui/Icon.js";

/** An entry the agent's "..." menu shows above Rename, Stop and Remove, such as its Changes or Terminal. */
export type ToolAction = {
  label: string;
  icon: SwipeAction["icon"];
  description?: string;
  /** Sits in the row of tiles on top. Its description is only read aloud. */
  tile?: boolean;
  /** One line under the menu's title, so every tile keeps the same height and content. */
  note?: string;
  onPress: () => void;
};

type Target =
  | { kind: "agent"; thread: ThreadProjection; name: string; providerName: string; tools?: ToolAction[] }
  | { kind: "shell"; terminal: TerminalProjection };

function shellName(terminal: TerminalProjection): string {
  return terminal.title || "Shell";
}

/**
 * Rename, Stop, and Remove for agents and Stop for shells, shared by the swipe actions and the
 * long-press sheet so both always offer the same things.
 */
export function useListActions(onError: (message: string | undefined) => void) {
  const link = useLink();
  const machine = useMachine();
  const palette = usePalette();
  const { prefs, setPref } = usePrefs();
  const [menu, setMenu] = useState<Target>();
  const [renaming, setRenaming] = useState<Extract<Target, { kind: "agent" }>>();
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [renameError, setRenameError] = useState<string>();

  const run = async (command: Record<string, unknown> & { type: string }, fallback: string) => {
    onError(undefined);
    const outcome = await sendCommand(link, command, fallback);
    if (!outcome.ok) onError(outcome.error);
    return outcome.ok;
  };

  const startRename = (target: Extract<Target, { kind: "agent" }>) => {
    setMenu(undefined);
    setDraft(target.thread.name ?? "");
    setRenameError(undefined);
    setRenaming(target);
  };

  const saveName = async () => {
    if (!renaming) return;
    const trimmed = draft.trim();
    const parsed = trimmed ? AgentName.safeParse(trimmed) : undefined;
    if (parsed && !parsed.success) {
      setRenameError(parsed.error.issues[0]?.message ?? "Choose another name.");
      return;
    }
    setSaving(true);
    setRenameError(undefined);
    const outcome = await sendCommand(
      link,
      { type: "thread.rename", threadId: renaming.thread.threadId, name: trimmed || null },
      "The name could not be saved.",
    );
    setSaving(false);
    if (outcome.ok) setRenaming(undefined);
    else setRenameError(outcome.error);
  };

  const stopAgent = (target: Extract<Target, { kind: "agent" }>) => {
    setMenu(undefined);
    Alert.alert(
      `Stop ${target.name}?`,
      `The agent's process ends on ${machine?.name ?? "the desktop"}. The conversation stays.`,
      [
        { text: "Keep running", style: "cancel" },
        {
          text: "Stop agent",
          style: "destructive",
          onPress: () =>
            void run({ type: "thread.stop", threadId: target.thread.threadId }, "The agent could not be stopped."),
        },
      ],
    );
  };

  const removeAgent = (target: Extract<Target, { kind: "agent" }>) => {
    setMenu(undefined);
    const sessionId = target.thread.sessionId;
    if (!sessionId) {
      onError("This agent can only be removed on the desktop.");
      return;
    }
    Alert.alert(
      `Remove ${target.name}?`,
      "This stops the agent and deletes its conversation for good. The worktree and its files stay.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Remove agent",
          style: "destructive",
          onPress: () => void run({ type: "session.delete", sessionId }, "The agent could not be removed."),
        },
      ],
    );
  };

  const stopShell = (terminal: TerminalProjection) => {
    setMenu(undefined);
    Alert.alert(`Stop ${shellName(terminal)}?`, "The shell and whatever runs in it end on the desktop.", [
      { text: "Keep running", style: "cancel" },
      {
        text: "Stop shell",
        style: "destructive",
        onPress: () =>
          void run({ type: "terminal.stop", terminalId: terminal.terminalId }, "The shell could not be stopped."),
      },
    ]);
  };

  const setThreadDone = (threadId: string, done: boolean) => {
    setMenu(undefined);
    const next = done
      ? prefs.doneThreads.includes(threadId)
        ? prefs.doneThreads
        : [...prefs.doneThreads, threadId]
      : prefs.doneThreads.filter((id) => id !== threadId);
    setPref("doneThreads", next);
  };

  const agentActions = (thread: ThreadProjection, name: string, providerName: string): SwipeAction[] => {
    const target = { kind: "agent", thread, name, providerName } as const;
    const live = thread.status !== "stopped" && thread.status !== "failed";
    const busy = thread.status === "working" || thread.status === "starting" || thread.status === "waiting";
    if (machine) return live ? [{ label: "Stop", icon: "stop", onPress: () => stopAgent(target) }] : [];
    const markedDone = prefs.doneThreads.includes(thread.threadId);
    return [
      ...(!busy && markedDone
        ? [{ label: "Active", icon: "check" as const, onPress: () => setThreadDone(thread.threadId, false) }]
        : !busy && thread.status !== "stopped"
          ? [{ label: "Done", icon: "check" as const, onPress: () => setThreadDone(thread.threadId, true) }]
          : []),
      { label: "Rename", icon: "pencil", onPress: () => startRename(target) },
      ...(live ? [{ label: "Stop", icon: "stop" as const, onPress: () => stopAgent(target) }] : []),
      { label: "Remove", icon: "trash", tone: "danger", onPress: () => removeAgent(target) },
    ];
  };

  const shellActions = (terminal: TerminalProjection): SwipeAction[] => [
    { label: "Stop", icon: "stop", tone: "danger", onPress: () => stopShell(terminal) },
  ];

  const menuActions =
    menu?.kind === "agent"
      ? agentActions(menu.thread, menu.name, menu.providerName)
      : menu?.kind === "shell"
        ? shellActions(menu.terminal)
        : [];

  const tools = menu?.kind === "agent" ? (menu.tools ?? []) : [];
  const tiles = tools.filter((tool) => tool.tile);
  const rows = tools.filter((tool) => !tool.tile);
  // iOS drops an alert or a second sheet shown while this sheet is still closing.
  const pick = (onPress: () => void) => {
    setMenu(undefined);
    setTimeout(onPress, Platform.OS === "ios" ? 350 : 0);
  };
  // Stop and Remove end something, so a line keeps them away from the everyday ones.
  const firstEnding = menuActions.findIndex((action) => action.label === "Stop" || action.label === "Remove");

  const sheets: ReactNode = (
    <>
      <Sheet
        visible={menu !== undefined}
        title={menu?.kind === "agent" ? menu.name : menu ? shellName(menu.terminal) : undefined}
        subtitle={tiles.find((tool) => tool.note)?.note}
        onClose={() => setMenu(undefined)}
      >
        {tiles.length > 0 ? (
          <View style={local.tiles}>
            {tiles.map((tool) => (
              <Tappable
                key={tool.label}
                accessibilityRole="button"
                accessibilityLabel={tool.description ? `${tool.label}, ${tool.description}` : tool.label}
                onPress={() => pick(tool.onPress)}
                focusRadius={radius.island}
                style={({ pressed }) => [
                  local.tile,
                  { backgroundColor: pressed ? palette.overlay : palette.raised, borderColor: palette.border },
                ]}
              >
                <Icon name={tool.icon} size={20} color={palette.text} />
                <Text style={[local.tileLabel, { color: palette.text }]} numberOfLines={1}>
                  {tool.label}
                </Text>
              </Tappable>
            ))}
          </View>
        ) : null}
        {rows.map((tool) => (
          <SheetOption
            key={`tool:${tool.label}`}
            icon={tool.icon}
            label={tool.label}
            description={tool.description}
            onPress={() => pick(tool.onPress)}
          />
        ))}
        {menuActions.map((action, index) => (
          <Fragment key={action.label}>
            {index === firstEnding && (index > 0 || tools.length > 0) ? (
              <View style={[local.rule, { backgroundColor: palette.separator }]} />
            ) : null}
            <SheetOption
              icon={action.icon}
              label={
                action.label === "Rename"
                  ? "Rename chat"
                  : action.label === "Done"
                    ? "Mark as done"
                    : action.label === "Active"
                      ? "Move back to active"
                      : `${action.label} ${menu?.kind === "shell" ? "shell" : "agent"}`
              }
              tone={action.tone ?? "default"}
              onPress={() => pick(action.onPress)}
            />
          </Fragment>
        ))}
      </Sheet>
      <Sheet
        visible={renaming !== undefined}
        title="Rename chat"
        subtitle={
          renaming
            ? `The chat list and the desktop show this name. Leave it empty to call it ${renaming.providerName}.`
            : undefined
        }
        onClose={() => setRenaming(undefined)}
      >
        <View style={local.form}>
          <Field
            accessibilityLabel="Chat name"
            value={draft}
            onChangeText={(value) => {
              setDraft(value);
              setRenameError(undefined);
            }}
            placeholder={renaming?.providerName}
            maxLength={MAX_AGENT_NAME_LENGTH}
            autoFocus
            autoCorrect={false}
            returnKeyType="done"
            onSubmitEditing={() => void saveName()}
            error={renameError}
          />
          <View style={local.buttons}>
            <Button label="Cancel" variant="quiet" grow onPress={() => setRenaming(undefined)} />
            <Button
              label="Save"
              variant="primary"
              grow
              busy={saving}
              busyLabel="Saving…"
              onPress={() => void saveName()}
            />
          </View>
        </View>
      </Sheet>
    </>
  );

  return {
    agentActions,
    shellActions,
    openAgentMenu: (thread: ThreadProjection, name: string, providerName: string, tools?: ToolAction[]) =>
      setMenu({ kind: "agent", thread, name, providerName, ...(tools ? { tools } : {}) }),
    openShellMenu: (terminal: TerminalProjection) => setMenu({ kind: "shell", terminal }),
    stopShell,
    sheets,
  };
}

export type ListActions = ReturnType<typeof useListActions>;

const local = StyleSheet.create({
  tiles: { flexDirection: "row", gap: space.sm, paddingHorizontal: space.sm, paddingBottom: space.sm },
  tile: {
    flex: 1,
    minWidth: 0,
    minHeight: 72,
    alignItems: "center",
    justifyContent: "center",
    gap: space.xs,
    paddingVertical: space.sm + 2,
    paddingHorizontal: space.xs,
    borderRadius: radius.island,
    borderWidth: StyleSheet.hairlineWidth,
  },
  tileLabel: { ...type.meta, fontWeight: "500" },
  rule: { height: StyleSheet.hairlineWidth, marginHorizontal: space.md, marginVertical: space.xs },
  form: { gap: space.md, paddingHorizontal: space.md, paddingBottom: space.xs },
  buttons: { flexDirection: "row", gap: space.sm },
});
