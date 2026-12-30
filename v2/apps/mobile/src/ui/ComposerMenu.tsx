import {
  CONTEXT_GROUPS,
  type ComposerCommand,
  type ComposerTrigger,
  type ContextKind,
  detectTrigger,
  fileName,
  matchCommands,
  matchContext,
  matchFiles,
  matchPrompts,
  matchSkills,
  replaceTrigger,
  type SkillChoice,
  skillChoices,
} from "@zli-v2/client-runtime";
import type { FileListEntry, PhonePrompt, SkillListResult, ThreadProjection } from "@zli-v2/contracts";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  ScrollView,
  StyleSheet,
  Text,
  type TextInputProps,
  useWindowDimensions,
  View,
} from "react-native";

import { useLink, useLinkSnapshot } from "../LinkContext.js";
import { addChip, chipKey, chipLabel, type DraftChip, type Recipient } from "../lib/composerChips.js";
import {
  type ContextSources,
  contextChoices,
  readContextSources,
  readFiles,
  readPrompts,
  readSkills,
  recipients,
} from "../lib/composerSources.js";
import { changeChips, useChips } from "../lib/drafts.js";
import { radius, space, TAP, type, usePalette } from "../theme.js";
import { Tappable } from "./components.js";
import { Icon, type IconName } from "./Icon.js";
import { ProviderMark } from "./ProviderMark.js";

export const CONTEXT_ICONS: Record<ContextKind, IconName> = {
  diff: "diff",
  chat: "message",
  pullRequest: "pullRequest",
  issue: "alert",
  branch: "branch",
  terminal: "terminal",
  browser: "globe",
};

type MenuRow = { key: string; leading: ReactNode; label: string; detail?: string | undefined; onPick: () => void };
type MenuGroup = { title: string; rows: MenuRow[] };
export type MenuView = { title: string; groups: MenuGroup[]; loading: boolean; note?: string | undefined };

type Read<Value> = { key: string; value?: Value; error?: string };

/** Reads a list while its key is set, and keeps the last answer while the same list is read again. */
function useRead<Value>(key: string | undefined, read: () => Promise<Value>): Read<Value> | undefined {
  const [state, setState] = useState<Read<Value>>();
  // biome-ignore lint/correctness/useExhaustiveDependencies: the key names what read loads.
  useEffect(() => {
    if (!key) return undefined;
    let live = true;
    read().then(
      (value) => live && setState({ key, value }),
      (cause: unknown) =>
        live && setState({ key, error: cause instanceof Error ? cause.message : "The desktop did not answer." }),
    );
    return () => {
      live = false;
    };
  }, [key]);
  return state?.key === key ? state : undefined;
}

/**
 * The lists a message box opens while the person types: "@" files and people, "#" what ZLI knows about, "$" skills, and
 * "/" at the start commands and saved prompts. What is picked goes with the draft as a chip. Give `inputProps` to the
 * text box.
 */
export function useComposerMenu(options: {
  draftKey: string;
  draft: string;
  setDraft: (text: string) => void;
  /** Off where the desktop would refuse to be asked, such as for a chat on another machine. */
  enabled: boolean;
  worktreeId: string | undefined;
  projectId: string | undefined;
  provider: string | undefined;
  /** The chat it writes to. Without one, "@" lists only files. */
  thread?: ThreadProjection | undefined;
  commands?: readonly ComposerCommand[];
}) {
  const { draftKey, draft, setDraft, enabled, worktreeId, projectId, provider, thread } = options;
  const link = useLink();
  const { projection, capabilities, state, generation } = useLinkSnapshot();
  const chips = useChips(draftKey);
  const palette = usePalette();
  const [caret, setCaret] = useState(draft.length);
  // Set for one draw after a pick, to put the caret behind it. Kept longer, it would fight the keyboard.
  const [forced, setForced] = useState<{ start: number; end: number }>();
  const text = useRef(draft);
  const trigger = enabled && state.kind === "online" ? detectTrigger(draft, Math.min(caret, draft.length)) : undefined;
  const kind = trigger?.kind;
  const place = `${generation}:${worktreeId ?? ""}:${projectId ?? ""}`;

  const files = useRead<readonly FileListEntry[]>(kind === "file" && worktreeId ? `files:${place}` : undefined, () =>
    readFiles(link, worktreeId as string),
  );
  const skills = useRead<SkillListResult>(kind === "skill" ? `skills:${place}` : undefined, () =>
    readSkills(link, projectId),
  );
  const prompts = useRead<readonly PhonePrompt[]>(
    kind === "command" && capabilities.prompts ? `prompts:${place}` : undefined,
    () => readPrompts(link, projectId),
  );
  const context = useRead<ContextSources>(kind === "context" && worktreeId ? `context:${place}` : undefined, () =>
    readContextSources(link, worktreeId as string, projectId),
  );
  // A "$name" typed out in full counts too, so the names stay known after the list closes.
  const known = useRef<ReadonlySet<string>>(new Set());
  const choices = useMemo<SkillChoice[]>(() => {
    const found = skillChoices(skills?.value, provider);
    if (found.length > 0) known.current = new Set(found.map((skill) => skill.name));
    return found;
  }, [skills?.value, provider]);

  const replace = (at: ComposerTrigger, words: string) => {
    const next = replaceTrigger(draft, at, words);
    text.current = next.text;
    setDraft(next.text);
    setCaret(next.caret);
    setForced({ start: next.caret, end: next.caret });
  };
  const pick = (at: ComposerTrigger, chip: DraftChip) => {
    replace(at, "");
    changeChips(draftKey, (current) => addChip(current, chip));
  };
  const mark = (name: IconName) => <Icon name={name} size={18} color={palette.muted} />;

  const view = (): MenuView | undefined => {
    if (!trigger || !projection) return undefined;
    const { query } = trigger;
    switch (trigger.kind) {
      case "file": {
        const people = (thread ? recipients(projection, thread) : [])
          .filter((person) => person.name.toLowerCase().includes(query.toLowerCase()))
          .slice(0, query ? 6 : 4);
        const paths = files?.value ? matchFiles(query, files.value) : [];
        return {
          title: "Files and agents",
          loading: worktreeId !== undefined && !files,
          note: files?.error,
          groups: [
            {
              title: "Agents and buddies",
              rows: people.map((to: Recipient) => ({
                key: chipKey({ kind: "person", to }),
                leading:
                  to.kind === "peer" ? (
                    <ProviderMark provider={to.provider} size={18} color={palette.text} />
                  ) : (
                    mark("user")
                  ),
                label: to.name,
                detail: to.detail,
                onPick: () => pick(trigger, { kind: "person", to }),
              })),
            },
            {
              title: "Files",
              rows: paths.map((path) => ({
                key: path,
                leading: mark("file"),
                label: fileName(path),
                detail: path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : undefined,
                onPick: () => pick(trigger, { kind: "file", path }),
              })),
            },
          ],
        };
      }
      case "skill":
        return {
          title: "Skills",
          loading: !skills,
          note: skills?.error,
          groups: [
            {
              title: "",
              rows: matchSkills(query, choices).map((skill) => ({
                key: skill.name,
                leading: mark("sparkle"),
                label: skill.name,
                detail: skill.description,
                onPick: () => pick(trigger, { kind: "skill", name: skill.name }),
              })),
            },
          ],
        };
      case "command":
        return {
          title: "Commands and prompts",
          loading: capabilities.prompts && !prompts,
          note: prompts?.error,
          groups: [
            {
              title: "Commands",
              rows: matchCommands(query, options.commands ?? []).map((command) => ({
                key: `command:${command.name}`,
                leading: mark("chevronRight"),
                label: `/${command.name}`,
                detail: command.description,
                onPick: () => {
                  replace(trigger, command.insert ?? "");
                  command.run?.();
                },
              })),
            },
            {
              title: "Saved prompts",
              rows: matchPrompts(prompts?.value ?? [], query).map((prompt) => ({
                key: prompt.key,
                leading: mark("file"),
                label: prompt.name,
                detail: prompt.prompt.replace(/\s+/gu, " ").trim(),
                onPick: () => replace(trigger, prompt.prompt),
              })),
            },
          ],
        };
      case "context": {
        if (!worktreeId) return undefined;
        const found = matchContext(
          query,
          contextChoices(link, projection, { worktreeId, projectId, threadId: thread?.threadId }, context?.value),
        );
        const kinds = [...new Set(found.map((choice) => choice.kind))];
        return {
          title: "Add context",
          loading: !context,
          note: context?.error,
          groups: kinds.map((entry) => ({
            title: CONTEXT_GROUPS[entry],
            rows: found
              .filter((choice) => choice.kind === entry)
              .map((choice) => ({
                key: choice.key,
                leading: mark(CONTEXT_ICONS[entry]),
                label: choice.label,
                detail: choice.detail,
                onPick: () => pick(trigger, { kind: "context", choice }),
              })),
          })),
        };
      }
    }
  };

  /** Opens a list from a button, for people who do not know the keys. */
  const open = (character: "@" | "#" | "$" | "/") => {
    const next =
      character === "/" ? `/${draft}` : draft && !/\s$/u.test(draft) ? `${draft} ${character}` : `${draft}${character}`;
    const at = character === "/" ? 1 : next.length;
    text.current = next;
    setDraft(next);
    setCaret(at);
    setForced({ start: at, end: at });
  };

  const inputProps: Pick<TextInputProps, "onSelectionChange" | "selection"> & {
    onChangeText: (text: string) => void;
  } = {
    onChangeText: (next) => {
      // The new place of the caret arrives after the words. Typing at the end keeps it at the end meanwhile.
      if (caret >= text.current.length) setCaret(next.length);
      text.current = next;
      setForced(undefined);
      setDraft(next);
    },
    onSelectionChange: ({ nativeEvent: { selection } }) => {
      setForced(undefined);
      setCaret(selection.end);
    },
    ...(forced ? { selection: forced } : {}),
  };

  return {
    chips,
    inputProps,
    open,
    knownSkills: () => known.current,
    menu: view(),
    removeChip: (key: string) => changeChips(draftKey, (current) => current.filter((chip) => chipKey(chip) !== key)),
  };
}

/** The open list, inside the message box above the words. It goes away when nothing fits what is typed. */
export function ComposerMenu({ view }: { view: MenuView | undefined }) {
  const palette = usePalette();
  const { height } = useWindowDimensions();
  const groups = view?.groups.filter((group) => group.rows.length > 0) ?? [];
  if (!view || (groups.length === 0 && !view.loading && !view.note)) return null;
  return (
    <View style={[local.menu, { borderBottomColor: palette.border }]} accessibilityLabel={view.title}>
      <ScrollView
        style={{ maxHeight: Math.max(TAP * 3, height * 0.28) }}
        keyboardShouldPersistTaps="always"
        nestedScrollEnabled
      >
        {groups.map((group) => (
          <View key={group.title}>
            {group.title ? (
              <Text accessibilityRole="header" style={[local.group, { color: palette.muted }]}>
                {group.title}
              </Text>
            ) : null}
            {group.rows.map((row) => (
              <Tappable
                key={row.key}
                accessibilityRole="button"
                accessibilityLabel={row.detail ? `${row.label}, ${row.detail}` : row.label}
                onPress={row.onPick}
                focusRadius={radius.sm}
                style={({ pressed }) => [local.row, pressed ? { backgroundColor: palette.raised } : null]}
              >
                <View style={local.mark}>{row.leading}</View>
                <View style={local.words}>
                  <Text style={[local.label, { color: palette.text }]} numberOfLines={1}>
                    {row.label}
                  </Text>
                  {row.detail ? (
                    <Text style={[local.detail, { color: palette.muted }]} numberOfLines={1}>
                      {row.detail}
                    </Text>
                  ) : null}
                </View>
              </Tappable>
            ))}
          </View>
        ))}
        {view.loading ? (
          <View style={local.row}>
            <ActivityIndicator size="small" color={palette.muted} />
            <Text style={[local.detail, { color: palette.muted }]}>Asking the desktop</Text>
          </View>
        ) : null}
        {view.note ? (
          <Text accessibilityLiveRegion="polite" style={[local.note, { color: palette.muted }]}>
            {view.note}
          </Text>
        ) : null}
      </ScrollView>
    </View>
  );
}

function chipIcon(chip: DraftChip): IconName {
  switch (chip.kind) {
    case "file":
      return "file";
    case "skill":
      return "sparkle";
    case "context":
      return CONTEXT_ICONS[chip.choice.kind];
    case "quote":
      return "message";
    case "person":
      return "user";
  }
}

/** What was picked for this message. A tap takes one off. */
export function ChipStrip({ chips, onRemove }: { chips: readonly DraftChip[]; onRemove: (key: string) => void }) {
  const palette = usePalette();
  if (chips.length === 0) return null;
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      keyboardShouldPersistTaps="always"
      contentContainerStyle={local.chips}
    >
      {chips.map((chip) => (
        <Tappable
          key={chipKey(chip)}
          accessibilityRole="button"
          accessibilityLabel={`Remove ${chipLabel(chip)}`}
          onPress={() => onRemove(chipKey(chip))}
          hitSlop={4}
          focusRadius={radius.round}
          style={({ pressed }) => [
            local.chip,
            { backgroundColor: pressed ? palette.overlay : palette.raised, borderColor: palette.border },
          ]}
        >
          <Icon name={chipIcon(chip)} size={14} color={palette.muted} />
          <Text style={[local.chipLabel, { color: palette.text }]} numberOfLines={1}>
            {chipLabel(chip)}
          </Text>
          <Icon name="x" size={13} color={palette.muted} />
        </Tappable>
      ))}
    </ScrollView>
  );
}

const local = StyleSheet.create({
  menu: { borderBottomWidth: StyleSheet.hairlineWidth, paddingBottom: space.xs },
  group: {
    ...type.meta,
    fontWeight: "600",
    paddingHorizontal: space.md,
    paddingTop: space.sm,
    paddingBottom: space.xxs,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    minHeight: TAP,
    paddingHorizontal: space.md,
    paddingVertical: space.xs,
    borderRadius: radius.sm,
  },
  mark: { width: 20, alignItems: "center" },
  words: { flex: 1, minWidth: 0 },
  label: { ...type.footnote, fontWeight: "500" },
  detail: { ...type.caption },
  note: { ...type.meta, paddingHorizontal: space.md, paddingVertical: space.sm },
  chips: { gap: space.xs + 2, paddingHorizontal: space.sm, paddingVertical: space.xs + 2 },
  chip: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs + 2,
    minHeight: 36,
    maxWidth: 240,
    paddingHorizontal: space.md,
    borderRadius: radius.round,
    borderWidth: StyleSheet.hairlineWidth,
  },
  chipLabel: { ...type.meta, flexShrink: 1 },
});
