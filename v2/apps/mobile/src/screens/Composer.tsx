import {
  COMPACT_PATTERN,
  type ComposerCommand,
  compactFocus,
  heldText,
  type ReplacedRange,
  reasoningLabel,
  reasoningLevels,
  reasoningNoun,
  startingReasoningLevel,
  switchText,
} from "@zli-v2/client-runtime";
import {
  type ChatSwitchAction,
  type ChatSwitchSummary,
  type PermissionMode,
  type ProviderDiscovery,
  savedPermission,
  startingPermission,
  type ThreadProjection,
  type ThreadQueuedMessage,
  type ThreadSuggestion,
} from "@zli-v2/contracts";
import { type ComponentRef, useEffect, useMemo, useRef, useState } from "react";
import { ScrollView, StyleSheet, Text, TextInput, View } from "react-native";

import { useLink, useMachine } from "../LinkContext.js";
import { attachmentUploads, heldPhotos, MAX_ATTACHMENTS } from "../lib/attachments.js";
import { type CompactView, compactChat } from "../lib/compact.js";
import { composeMessage, hasMessage, type Recipient, saidText } from "../lib/composerChips.js";
import { sendToRecipients } from "../lib/composerSources.js";
import {
  type DraftEdit,
  endEdit,
  readDraft,
  returnDraft,
  type TakenDraft,
  takeDraft,
  useDraft,
  useDraftEdit,
} from "../lib/drafts.js";
import type { EditPlan } from "../lib/editMessage.js";
import { type CommandOutcome, sendCommand } from "../lib/launch.js";
import { type FoundProvider, type ProviderAccountOption, providerAccountsFromReadings } from "../lib/models.js";
import { permissionOption } from "../lib/permissions.js";
import type { SideQuestion } from "../lib/sideChat.js";
import { readAccounts, readLimits } from "../lib/usage.js";
import { usePrefs } from "../PrefsContext.js";
import { newId } from "../platform.js";
import { radius, space, TAP, type, usePalette } from "../theme.js";
import { PasteImageButton, PhotoStrip, useClipboardImage, usePhotoDrafts } from "../ui/AttachPhotos.js";
import { ChipStrip, ComposerMenu, useComposerMenu } from "../ui/ComposerMenu.js";
import { CompactSheet, ContextMeter } from "../ui/ContextMeter.js";
import { Button, IconButton, SheetOption, StopButton, Tappable } from "../ui/components.js";
import { Icon } from "../ui/Icon.js";
import { ModelChip, ModelPicker } from "../ui/ModelPicker.js";
import { usePastedSecrets } from "../ui/PastedSecrets.js";
import { StartRunsSheet, useCanStartRuns } from "./StartRunsSheet.js";

const NO_MESSAGES: readonly ThreadQueuedMessage[] = [];
/** Suggestions the person waved away, for as long as the app runs. */
const dismissed = new Set<string>();
/** Chats whose note about a nearly full context the person waved away. */
const lowDismissed = new Set<string>();

/**
 * The desktop composer on a phone: the message, then one row with + for photos and files, one Model chip (model,
 * reasoning and permissions), how full the context is, and Send. "@", "#", "$" and "/" open lists over the words. While the agent works and nothing is typed, Send's place holds Stop. Another
 * agent picked under Model takes the chat over once the reply is done.
 */
export function Composer({
  thread,
  name,
  queued = NO_MESSAGES,
  waiting,
  movesChats = false,
  needsContext = false,
  draftKey = thread.threadId,
  placeholder = `Message ${name}`,
  provider,
  allProviders,
  hasMessages,
  online,
  running,
  interrupting,
  onInterrupt,
  onSwitchAgent,
  onError,
  submit,
  suggestion,
  projectId,
  compact,
  onNew,
  onAside,
  planEdit,
  onReplaced,
  focusAt = 0,
}: {
  thread: ThreadProjection;
  name: string;
  /** The project the chat is in, for its skills, prompts and issues. */
  projectId?: string | undefined;
  /** How full the context is. Left out where the chat cannot be compacted, such as a side chat. */
  compact?: CompactView | undefined;
  /** Starts another chat, for "/new". */
  onNew?: (() => void) | undefined;
  /** Opens the side chat, with a question typed after "/btw". */
  onAside?: ((question: string) => void) | undefined;
  /** What goes along with the new version of a sent message. */
  planEdit?: ((edit: DraftEdit) => EditPlan) | undefined;
  /** An edit of an older message went out, and this is what it replaced. */
  onReplaced?: ((range: ReplacedRange) => void) | undefined;
  /** Goes up to put the caret in the box. */
  focusAt?: number;
  queued?: readonly ThreadQueuedMessage[];
  /** The switch to another agent this chat waits for. */
  waiting?: ChatSwitchSummary | undefined;
  /** Whether the desktop moves a chat to another agent itself, also in the middle of a reply. */
  movesChats?: boolean;
  /** Whether the agent took the chat over and has not read the conversation yet. */
  needsContext?: boolean;
  /** What the unsent words are kept under, when that is not this chat. */
  draftKey?: string;
  placeholder?: string;
  provider: ProviderDiscovery | undefined;
  allProviders?: readonly ProviderDiscovery[] | undefined;
  hasMessages: boolean;
  online: boolean;
  running: boolean;
  interrupting: boolean;
  onInterrupt: () => void;
  onSwitchAgent?:
    | ((provider: string, model: string | undefined, accountId?: string) => Promise<void> | void)
    | undefined;
  onError: (message: string | undefined) => void;
  /** Sends the message some other way than to this chat. */
  submit?: (question: SideQuestion) => Promise<CommandOutcome>;
  /** A guess at the next message, offered while nothing is typed. */
  suggestion?: ThreadSuggestion | undefined;
}) {
  const link = useLink();
  const machine = useMachine();
  const palette = usePalette();
  const [draft, setDraft] = useDraft(draftKey);
  const canRun = useCanStartRuns(thread.threadId) && !submit;
  const [startingRuns, setStartingRuns] = useState(false);
  const edit = useDraftEdit(draftKey);
  const [compactOpen, setCompactOpen] = useState(false);
  const [sentTo, setSentTo] = useState<string>();
  const input = useRef<ComponentRef<typeof TextInput>>(null);
  useEffect(() => {
    if (focusAt > 0) input.current?.focus();
  }, [focusAt]);
  const commands: ComposerCommand[] = [
    ...(onNew ? [{ name: "new", description: "Start a new chat", run: onNew }] : []),
    ...(onAside
      ? [{ name: "btw", description: "Ask a side question while the agent works", run: () => onAside("") }]
      : []),
    ...(compact
      ? [
          {
            name: "compact",
            description: "Swap the conversation for a summary, to make room",
            run: () => setCompactOpen(true),
          },
        ]
      : []),
  ];
  const menu = useComposerMenu({
    draftKey,
    draft,
    setDraft,
    enabled: !machine,
    worktreeId: thread.worktreeId,
    projectId,
    provider: thread.provider,
    thread: submit ? undefined : thread,
    commands,
  });
  const { chips } = menu;
  // A pasted key is held back before the menu sees it. What passes goes on through the menu, which follows the caret.
  const pastedSecrets = usePastedSecrets({
    draft,
    setDraft: menu.inputProps.onChangeText,
    projectId,
    online,
  });
  const drafts = usePhotoDrafts(onError, draftKey, (close, photos) => {
    const added = photos.length > 0 || chips.length > 0;
    const openMenu = (character: "@" | "/") => {
      close();
      menu.open(character);
      // The keyboard cannot open under the sheet, so the box takes focus once that is gone.
      setTimeout(() => input.current?.focus(), 250);
    };
    return (
      <>
        <SheetOption
          icon="folder"
          label="Project files and context"
          description="Or type @ for files, # for chats and changes, $ for skills"
          onPress={() => openMenu("@")}
        />
        <SheetOption
          icon="zap"
          label="Commands and saved prompts"
          description="Or type / at the start of a message"
          onPress={() => openMenu("/")}
        />
        {canRun ? (
          <SheetOption
            icon="users"
            label="Send to several agents"
            description={
              added
                ? "Runs take words only. Remove what you added first."
                : draft.trim()
                  ? "Each works in its own worktree. Keep the best one."
                  : "Write a message first."
            }
            disabled={added || !draft.trim()}
            onPress={() => {
              close();
              setStartingRuns(true);
            }}
          />
        ) : null}
      </>
    );
  });
  const [sending, setSending] = useState<"queue" | "steer">();
  const [focused, setFocused] = useState(false);
  const [picking, setPicking] = useState(false);
  const [, setDismissals] = useState(0);
  const [accounts, setAccounts] = useState<ProviderAccountOption[]>([]);
  const [model, setModel] = useState<string | undefined>(thread.model);
  const availableProviders = useMemo<FoundProvider[]>(() => {
    const found = (allProviders ?? []).filter((entry): entry is FoundProvider => entry.status === "found");
    if (found.length > 0) return found;
    return provider?.status === "found" ? [provider] : [];
  }, [allProviders, provider]);
  useEffect(() => {
    if (!picking || !online || machine) return;
    let active = true;
    void Promise.all([readLimits(link), readAccounts(link)]).then(([limits, names]) => {
      if (!active || limits.kind === "failed") return;
      setAccounts(
        providerAccountsFromReadings(limits.value.readings, names.kind === "loaded" ? names.value.accounts : []),
      );
    });
    return () => {
      active = false;
    };
  }, [picking, online, machine, link]);
  const threadMode = savedPermission(thread.provider, thread.permissionMode);
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(threadMode);
  useEffect(() => setPermissionMode(threadMode), [threadMode]);
  const clipboardImage = useClipboardImage(focused);

  const switching = waiting?.running === true;
  // A level picked along with a switch to this agent holds from its first message.
  const [chosenReasoning, setChosenReasoning] = useState<string | null | undefined>(() =>
    waiting?.startedThreadId === thread.threadId ? waiting.reasoningEffort : undefined,
  );

  const models = provider?.status === "found" ? (provider.models ?? []) : [];
  const reasoning = reasoningLevels(models, model, thread.capabilities, provider);
  // As on the desktop: a new chat starts on Medium when the model has it, and a level the model does not
  // take falls back to the model's default instead of failing the turn. null is "Default", picked.
  const startingReasoning = startingReasoningLevel(reasoning.levels);
  const reasoningEffort =
    chosenReasoning === null
      ? undefined
      : ([chosenReasoning, thread.reasoningEffort].find(
          (level) => level !== undefined && reasoning.levels.includes(level),
        ) ?? startingReasoning);
  const modelLabel = model ? (models.find((candidate) => candidate.id === model)?.label ?? model) : "Default model";
  const modelLocked = thread.capabilities.modelSwitch === "unsupported" && hasMessages;
  const permissionSwitch = thread.capabilities.permissionSwitch === "in-session";
  const photos = drafts.photos;

  /** Asks the desktop, which keeps the waiting switch. True when it did. */
  const ask = async (action: ChatSwitchAction): Promise<boolean> => {
    onError(undefined);
    const { error, held } = await link.switchAgent(action);
    if (error) onError(error);
    if (held?.length) {
      setDraft([...held.map((message) => message.text), readDraft(draftKey)].filter(Boolean).join("\n\n"));
      drafts.restore(heldPhotos(held, newId));
    }
    return error === undefined;
  };
  const switchTo = (
    entry: FoundProvider,
    next: string | undefined,
    accountId: string | undefined,
    level = reasoningEffort,
    mode = permissionMode,
  ) => {
    const offered = reasoningLevels(entry.models, next, {}, entry).levels;
    const kept = level && offered.includes(level) ? level : undefined;
    const label = next ? (entry.models?.find((candidate) => candidate.id === next)?.label ?? next) : undefined;
    const account = accountId && accountId !== "usual" ? accountId : undefined;
    void ask({
      action: "set",
      change: {
        threadId: thread.threadId,
        provider: entry.provider,
        label: [entry.displayName, label, kept ? reasoningLabel(kept) : undefined].filter(Boolean).join(" · "),
        ...(next ? { model: next } : {}),
        ...(account ? { accountId: account } : {}),
        ...(kept ? { reasoningEffort: kept } : {}),
        ...(mode !== threadMode ? { permissionMode: mode } : {}),
      },
    });
  };
  const cancelSwitch = () => {
    if (waiting && !switching) void ask({ action: "cancel", threadId: thread.threadId });
  };
  // While a switch waits the next message goes to the new agent, so the picker shows that one and its levels.
  const target =
    waiting && !switching && waiting.startedThreadId !== thread.threadId
      ? availableProviders.find((entry) => entry.provider === waiting.provider)
      : undefined;
  const offered = target ? reasoningLevels(target.models, waiting?.model, {}, target) : reasoning;
  const offeredDefault = startingReasoningLevel(offered.levels) ?? offered.defaultLevel;
  const shown = target
    ? {
        provider: target.provider,
        model: waiting?.model,
        accountId: waiting?.accountId,
        effort: waiting?.reasoningEffort ?? offeredDefault,
        permission: startingPermission(target.provider, waiting?.permissionMode ?? permissionMode),
      }
    : {
        provider: thread.provider,
        model,
        accountId: thread.accountId,
        effort: reasoningEffort,
        permission: permissionMode,
      };
  const shownLabel = target
    ? (target.models?.find((candidate) => candidate.id === shown.model)?.label ?? shown.model ?? "Default model")
    : modelLabel;

  // Reasoning and permission go out with the next message. Picked during a reply, they say so.
  const busy = running || thread.status === "waiting";
  const sentPermission = queued.findLast((message) => message.permissionMode)?.permissionMode ?? threadMode;
  const sentReasoning =
    queued.findLast((message) => message.reasoningEffort)?.reasoningEffort ??
    thread.reasoningEffort ??
    startingReasoning;
  const permissionPicked = permissionSwitch && permissionMode !== sentPermission;
  const reasoningPicked = chosenReasoning !== undefined && reasoningEffort !== sentReasoning;
  const settingsPicked = busy && !submit && !waiting && (permissionPicked || reasoningPicked);
  const applyBlocked =
    !waiting && !permissionPicked && queued.length > 0
      ? "Queued messages go first, with the level they were sent with."
      : undefined;
  const changeText = waiting
    ? switchText(waiting, { running: switching, queued: queued.length > 0 })
    : `${[
        permissionPicked ? permissionOption(permissionMode)?.label : undefined,
        reasoningPicked
          ? `${reasoningEffort ? reasoningLabel(reasoningEffort) : "Default"} ${reasoningNoun(thread.provider).toLowerCase()}`
          : undefined,
      ]
        .filter(Boolean)
        .join(" and ")} from your next message`;
  const changeDetail = waiting ? heldText(waiting.held, waiting.failed !== undefined) : applyBlocked;

  const applySettingsNow = async () => {
    onError(undefined);
    // A new permission mode always starts a new turn, ahead of the queue. Reasoning alone would join the running
    // turn of an agent that reads messages mid-reply and change nothing, so it queues and the reply is stopped.
    const steer = permissionPicked && running;
    const outcome = await sendCommand(
      link,
      {
        type: "thread.queue",
        threadId: thread.threadId,
        queueId: newId(),
        text: "Continue where you left off.",
        ...(model ? { model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(permissionPicked ? { permissionMode } : {}),
        ...(steer ? { steer: true } : {}),
      },
      "The change did not reach the desktop.",
    );
    if (!outcome.ok) onError(outcome.error);
    else if (!steer) onInterrupt();
  };
  // A message for the new agent waits with the switch, so there is nothing to steer or queue.
  const holds = waiting !== undefined && !waiting.failed;
  const queues = running && !holds;
  // While the agent works, Send does what the person picked in Settings; the other button does the rest.
  const steerFirst = usePrefs().prefs.whileWorking === "steer";
  // Something to send: words, photos or picks. Until then, a running agent's button stops it.
  const typed = hasMessage(draft, photos, chips);
  const canSend = online && typed && !pastedSecrets.holding && !sending && !drafts.attaching;
  const guess = suggestion && !typed && !waiting && !edit && !dismissed.has(suggestion.id) ? suggestion : undefined;
  const lowNote =
    compact?.lowNote && !compact.blocked && !typed && !waiting && !lowDismissed.has(thread.threadId)
      ? compact.lowNote
      : undefined;

  const compactNow = async (focus: string | undefined) => {
    onError(undefined);
    const outcome = await compactChat(link, thread, { model, reasoningEffort, focus }, newId);
    if (!outcome.ok) onError(outcome.error);
  };

  /** A "/" command typed out in full. True when it was one, so it is not sent as a message. */
  const runTyped = (): boolean => {
    const typedText = draft.trim();
    if (onAside && /^\/btw(?:\s|$)/iu.test(typedText)) {
      setDraft("");
      onAside(typedText.slice(4).trim());
      return true;
    }
    if (!compact || photos.length > 0 || chips.length > 0 || !COMPACT_PATTERN.test(typedText)) return false;
    if (compact.blocked) onError(compact.blocked);
    else {
      setDraft("");
      void compactNow(compactFocus(typedText));
    }
    return true;
  };

  /** Sends to the people picked with "@" and not to this chat's agent. Resolves with what went wrong. */
  const sendAway = async (taken: TakenDraft, to: readonly Recipient[], text: string): Promise<string | undefined> => {
    const { failed, error } = await sendToRecipients(link, { thread, projectId, to, text }, newId);
    if (failed.length === 0) {
      setSentTo(to.map((person) => `@${person.name}`).join(", "));
      return undefined;
    }
    const missed = new Set(failed);
    // Whoever has it already is left out, so sending again reaches only the others.
    returnDraft(draftKey, {
      ...taken,
      chips: taken.chips.filter((chip) => chip.kind !== "person" || missed.has(chip.to)),
    });
    return error;
  };

  /** Resolves with why the message did not go out. */
  const deliver = async (taken: TakenDraft, text: string, steer: boolean): Promise<string | undefined> => {
    const files = attachmentUploads(taken.photos);
    if (holds) {
      const message = { text, ...(files.length > 0 ? { files } : {}) };
      const { error } = await link.switchAgent({ action: "hold", threadId: thread.threadId, message });
      return error;
    }
    // Carrying on with this agent answers a failed switch, unless it still holds messages.
    if (waiting?.failed && waiting.held.length === 0) cancelSwitch();
    let context: string | undefined;
    if (movesChats && needsContext) {
      const answer = await link.switchAgent({ action: "context", threadId: thread.threadId });
      if (answer.error) return answer.error;
      context = answer.context;
    }
    const plan = taken.edit && planEdit?.(taken.edit);
    const read = [context, plan?.note].filter(Boolean).join("\n\n");
    const outcome = submit
      ? await submit({ text, model, reasoningEffort, permissionMode, attachments: files, steer })
      : await sendCommand(
          link,
          {
            type: "thread.queue",
            threadId: thread.threadId,
            queueId: newId(),
            text,
            ...(model ? { model } : {}),
            ...(reasoningEffort ? { reasoningEffort } : {}),
            ...(permissionSwitch && permissionMode !== threadMode ? { permissionMode } : {}),
            ...(files.length > 0 ? { attachments: files } : {}),
            ...(steer ? { steer: true } : {}),
            ...(read ? { context: read } : {}),
          },
          "The message did not reach the desktop.",
        );
    if (!outcome.ok) return outcome.error;
    if (plan?.range) onReplaced?.(plan.range);
    return undefined;
  };

  /** `steer` stops the running turn so this message goes next, as the desktop's Steer does. */
  const send = async (steer = false) => {
    if (!typed || runTyped()) return;
    onError(undefined);
    if (photos.length > MAX_ATTACHMENTS) {
      onError(`A message takes up to ${MAX_ATTACHMENTS} photos and files. Remove some first.`);
      return;
    }
    const to = chips.flatMap((chip) => (chip.kind === "person" ? [chip.to] : []));
    const first = to[0];
    if (first && photos.length > 0) {
      onError(`A message for @${first.name} can't take photos or files. Remove them, or take @${first.name} off.`);
      return;
    }
    if (first && !draft.trim()) {
      onError(`Say what @${first.name} should do.`);
      return;
    }
    setSending(steer ? "steer" : "queue");
    setSentTo(undefined);
    // The box empties now, so what is typed while this goes out stays for the next message.
    const taken = takeDraft(draftKey);
    const message = await composeMessage({
      text: saidText(taken.text, taken.photos),
      chips: taken.chips,
      photos: taken.photos,
      provider: holds ? waiting.provider : thread.provider,
      knownSkills: menu.knownSkills(),
    });
    let error: string | undefined;
    if (!message.ok) {
      error = message.error;
      returnDraft(draftKey, taken);
    } else if (first) {
      error = await sendAway(taken, to, message.text);
    } else {
      error = await deliver(taken, message.text, steer);
      if (error) returnDraft(draftKey, taken);
    }
    setSending(undefined);
    if (error) onError(error);
  };

  return (
    <View style={local.wrap}>
      {clipboardImage && drafts.room > 0 && !machine ? (
        <PasteImageButton onPress={drafts.paste} disabled={!online || drafts.attaching} />
      ) : null}
      <View
        style={[
          local.composer,
          { backgroundColor: palette.surface, borderColor: focused ? palette.accent : palette.border },
        ]}
      >
        {waiting || settingsPicked ? (
          <View style={[local.change, { borderBottomColor: palette.border }]}>
            <Text style={[local.changeText, { color: palette.text }]} accessibilityLiveRegion="polite">
              {changeText}
            </Text>
            {changeDetail ? (
              <Text style={[local.changeDetail, { color: palette.muted }]} numberOfLines={3}>
                {changeDetail}
              </Text>
            ) : null}
            {switching ? null : (
              <View style={local.changeActions}>
                <Button
                  label={waiting?.failed ? "Try again" : "Switch now"}
                  disabled={!online || applyBlocked !== undefined}
                  onPress={() =>
                    void (waiting
                      ? ask({ action: waiting.failed ? "retry" : "now", threadId: thread.threadId })
                      : applySettingsNow())
                  }
                />
                <Button
                  label="Cancel"
                  variant="quiet"
                  disabled={waiting !== undefined && !online}
                  onPress={() => {
                    if (waiting) return cancelSwitch();
                    setPermissionMode(threadMode);
                    setChosenReasoning(undefined);
                  }}
                />
              </View>
            )}
          </View>
        ) : null}
        {edit ? (
          <View style={[local.suggestion, { borderBottomColor: palette.border }]}>
            <Text style={[local.stripText, { color: palette.text }]} accessibilityLiveRegion="polite">
              {planEdit?.(edit).range
                ? "Editing an earlier message. Sending replaces it and what came after."
                : "Editing your last message"}
            </Text>
            <Button label="Cancel" variant="quiet" onPress={() => endEdit(draftKey)} />
          </View>
        ) : null}
        {lowNote && !guess ? (
          <View style={[local.suggestion, { borderBottomColor: palette.border }]}>
            <Text style={[local.stripText, { color: palette.text }]}>{lowNote}</Text>
            <Button label="Compact" disabled={!online} onPress={() => setCompactOpen(true)} />
            <IconButton
              icon="x"
              label="Dismiss"
              variant="plain"
              onPress={() => {
                lowDismissed.add(thread.threadId);
                setDismissals((count) => count + 1);
              }}
            />
          </View>
        ) : null}
        {sentTo && !typed ? (
          <View style={[local.suggestion, { borderBottomColor: palette.border }]}>
            <Text style={[local.stripText, { color: palette.muted }]} accessibilityLiveRegion="polite">
              {`Sent to ${sentTo}. The answer comes in their own chat.`}
            </Text>
            <IconButton icon="x" label="Dismiss" variant="plain" onPress={() => setSentTo(undefined)} />
          </View>
        ) : null}
        {guess ? (
          <View style={[local.suggestion, { borderBottomColor: palette.border }]}>
            <Tappable
              accessibilityRole="button"
              accessibilityLabel={`Use suggested message: ${guess.text}`}
              onPress={() => setDraft(guess.text)}
              focusRadius={radius.sm}
              style={({ pressed }) => [local.suggestionTake, pressed ? { opacity: 0.6 } : null]}
            >
              <Text style={[local.suggestionLabel, { color: palette.dim }]}>Suggested</Text>
              <Text style={[local.changeText, { color: palette.text }]} numberOfLines={2}>
                {guess.text}
              </Text>
            </Tappable>
            <IconButton
              icon="x"
              label="Dismiss suggestion"
              variant="plain"
              onPress={() => {
                dismissed.add(guess.id);
                setDismissals((count) => count + 1);
              }}
            />
          </View>
        ) : null}
        {pastedSecrets.notice}
        <PhotoStrip photos={photos} attaching={drafts.attaching} onRemove={drafts.remove} />
        <ChipStrip chips={chips} onRemove={menu.removeChip} />
        {focused ? <ComposerMenu view={menu.menu} /> : null}
        <TextInput
          ref={input}
          accessibilityLabel={`Message to ${name}`}
          value={draft}
          {...menu.inputProps}
          onChangeText={pastedSecrets.onChangeText}
          editable={!pastedSecrets.holding}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          placeholder={
            photos.length > 0
              ? "Say what to do with them"
              : queues
                ? steerFirst
                  ? "Steer now, or queue…"
                  : "Queue or steer a message…"
                : placeholder
          }
          placeholderTextColor={palette.dim}
          selectionColor={palette.accent}
          cursorColor={palette.accent}
          multiline
          style={[local.input, { color: palette.text }]}
        />
        <View style={local.footer}>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
            style={local.chipsScroll}
            contentContainerStyle={local.chips}
          >
            {machine ? null : (
              <IconButton
                icon="plus"
                label="Add photos, files or context"
                variant="plain"
                busy={drafts.attaching}
                disabled={!online}
                onPress={drafts.openSheet}
              />
            )}
            <ModelChip
              model={shown.model}
              label={shownLabel}
              levels={offered.levels}
              effort={shown.effort}
              permission={shown.permission}
              onPress={() => setPicking(true)}
            />
            {compact ? <ContextMeter view={compact} onPress={() => setCompactOpen(true)} /> : null}
          </ScrollView>
          <View style={local.sendGroup}>
            {queues && typed ? (
              <Tappable
                accessibilityRole="button"
                accessibilityLabel={steerFirst ? "Queue for after this turn" : "Steer: stop this turn and send now"}
                disabled={!canSend}
                onPress={() => void send(!steerFirst)}
                focusRadius={radius.round}
                style={({ pressed }) => [
                  local.altSend,
                  {
                    backgroundColor: pressed ? palette.overlay : palette.well,
                    borderColor: palette.border,
                    opacity: canSend ? 1 : 0.45,
                  },
                ]}
              >
                <Icon name={steerFirst ? "queue" : "steer"} size={14} color={palette.text} />
                <Text style={[local.altSendText, { color: palette.text }]}>{steerFirst ? "Queue" : "Steer"}</Text>
              </Tappable>
            ) : null}
            {running && !typed ? (
              // While the agent works and nothing is typed, the send button's place holds Stop.
              <StopButton
                label="Stop this turn"
                running={running}
                stopping={interrupting}
                disabled={!online}
                onPress={onInterrupt}
              />
            ) : (
              <IconButton
                icon={queues && steerFirst ? "steer" : "arrowUp"}
                label={queues ? (steerFirst ? "Steer: send now" : "Queue message") : "Send"}
                variant="primary"
                busy={sending === (queues && steerFirst ? "steer" : "queue")}
                disabled={!canSend}
                onPress={() => void send(queues && steerFirst)}
              />
            )}
          </View>
        </View>
      </View>

      {drafts.sheet}
      {compact ? (
        <CompactSheet
          visible={compactOpen}
          thread={thread}
          view={compact}
          online={online}
          onCompact={(focus) => {
            setCompactOpen(false);
            void compactNow(focus);
          }}
          onClose={() => setCompactOpen(false)}
        />
      ) : null}
      <StartRunsSheet
        visible={startingRuns}
        thread={thread}
        prompt={draft.trim()}
        onClose={() => setStartingRuns(false)}
        onStarted={() => {
          setStartingRuns(false);
          setDraft("");
        }}
      />
      <ModelPicker
        visible={picking}
        onClose={() => setPicking(false)}
        providers={availableProviders}
        accounts={accounts}
        value={{ provider: shown.provider, model: shown.model, accountId: shown.accountId }}
        agentSwitchBlocked={
          movesChats && onSwitchAgent
            ? switching
              ? "The chat is switching already."
              : undefined
            : onSwitchAgent
              ? running
                ? "Finish this turn to switch provider or account."
                : undefined
              : "Start a new chat to switch provider."
        }
        agentSwitchNote={
          busy ? "Takes over when this reply is done, with the conversation so far." : "Gets the conversation so far."
        }
        onModel={
          modelLocked && !onSwitchAgent
            ? undefined
            : (next) => {
                const sameProvider = next.provider === thread.provider;
                const sameAccount = (next.accountId ?? "usual") === (thread.accountId ?? "usual");
                if (sameProvider && sameAccount) {
                  cancelSwitch();
                  if (!modelLocked) setModel(next.model);
                } else if (movesChats && onSwitchAgent) {
                  const entry = availableProviders.find((candidate) => candidate.provider === next.provider);
                  if (!entry || switching) return;
                  setPicking(false);
                  switchTo(entry, next.model, next.accountId);
                } else if (onSwitchAgent && !running) {
                  setPicking(false);
                  void onSwitchAgent(next.provider, next.model, next.accountId);
                }
              }
        }
        modelNote={
          modelLocked ? `${name} keeps its model for the whole chat. Switch provider or start a new chat.` : undefined
        }
        levels={offered.levels}
        defaultLevel={offered.defaultLevel}
        effort={shown.effort}
        onEffort={(level) => {
          setChosenReasoning(level);
          if (target) switchTo(target, shown.model, shown.accountId, level ?? offeredDefault);
        }}
        permission={shown.permission}
        onPermission={
          target
            ? (mode) => switchTo(target, shown.model, shown.accountId, shown.effort, mode)
            : permissionSwitch
              ? setPermissionMode
              : undefined
        }
        permissionNote={`${name} keeps the permissions it started with.`}
      />
    </View>
  );
}

const local = StyleSheet.create({
  change: {
    gap: space.xs,
    paddingHorizontal: space.md,
    paddingTop: space.sm,
    paddingBottom: space.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  suggestion: {
    flexDirection: "row",
    alignItems: "center",
    paddingLeft: space.md + 2,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  stripText: { ...type.footnote, flex: 1, minWidth: 0, paddingVertical: space.sm + 2 },
  suggestionTake: { flex: 1, minWidth: 0, minHeight: TAP, justifyContent: "center", paddingVertical: space.sm },
  suggestionLabel: { ...type.caption },
  changeText: { ...type.footnote },
  changeDetail: { ...type.caption },
  changeActions: { flexDirection: "row", flexWrap: "wrap", gap: space.sm },
  wrap: { gap: space.sm },
  composer: {
    paddingHorizontal: space.xs + 2,
    paddingTop: space.xs,
    paddingBottom: space.xs + 1,
    borderRadius: 22,
    borderWidth: StyleSheet.hairlineWidth,
    shadowColor: "#000",
    shadowOpacity: 0.08,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 3 },
    elevation: 3,
  },
  input: {
    minHeight: TAP,
    maxHeight: 160,
    paddingHorizontal: space.md + 2,
    paddingTop: 12,
    paddingBottom: 6,
    ...type.body,
  },
  footer: { flexDirection: "row", alignItems: "center", gap: space.xs },
  chipsScroll: { flex: 1, minWidth: 0 },
  chips: { flexDirection: "row", alignItems: "center", gap: space.xs, paddingRight: space.sm },
  sendGroup: { flexDirection: "row", alignItems: "center", gap: space.xs },
  altSend: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    minHeight: 34,
    paddingHorizontal: space.sm + 2,
    borderRadius: radius.round,
    borderWidth: StyleSheet.hairlineWidth,
  },
  altSendText: { ...type.caption, fontWeight: "600" },
});
