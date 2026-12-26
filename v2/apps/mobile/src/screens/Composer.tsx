import {
  heldText,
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
import { useEffect, useMemo, useState } from "react";
import { ScrollView, StyleSheet, Text, TextInput, View } from "react-native";

import { useLink, useMachine } from "../LinkContext.js";
import { attachmentUploads, heldPhotos, MAX_ATTACHMENTS } from "../lib/attachments.js";
import { readDraft, useDraft } from "../lib/drafts.js";
import { type CommandOutcome, sendCommand } from "../lib/launch.js";
import { type FoundProvider, type ProviderAccountOption, providerAccountsFromReadings } from "../lib/models.js";
import { permissionOption } from "../lib/permissions.js";
import type { SideQuestion } from "../lib/sideChat.js";
import { usePrefs } from "../PrefsContext.js";
import { newId } from "../platform.js";
import { radius, space, TAP, type, usePalette } from "../theme.js";
import { PasteImageButton, PhotoStrip, useClipboardImage, usePhotoDrafts } from "../ui/AttachPhotos.js";
import { Button, IconButton, SheetOption, StopButton, Tappable } from "../ui/components.js";
import { Icon } from "../ui/Icon.js";
import { ModelChip, ModelPicker } from "../ui/ModelPicker.js";
import { StartRunsSheet, useCanStartRuns } from "./StartRunsSheet.js";

const NO_MESSAGES: readonly ThreadQueuedMessage[] = [];
/** Suggestions the person waved away, for as long as the app runs. */
const dismissed = new Set<string>();

/**
 * The desktop composer on a phone: the message, then one row with + for photos, one Model chip (model, reasoning
 * and permissions), and Send. While the agent works and nothing is typed, Send's place holds Stop. Another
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
}: {
  thread: ThreadProjection;
  name: string;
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
  const drafts = usePhotoDrafts(onError, draftKey, (close, photos) =>
    canRun ? (
      <SheetOption
        icon="users"
        label="Send to several agents"
        description={
          photos.length > 0
            ? "Runs take words only. Remove the photos first."
            : draft.trim()
              ? "Each works in its own worktree. Keep the best one."
              : "Write a message first."
        }
        disabled={photos.length > 0 || !draft.trim()}
        onPress={() => {
          close();
          setStartingRuns(true);
        }}
      />
    ) : null,
  );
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
    void link
      .command({ type: "limits.read" })
      .then((res) => {
        if (!active || !res.accepted || !res.result || typeof res.result !== "object") return;
        const readings = (res.result as { readings?: { provider: string; accountId: string; plan?: string }[] })
          .readings;
        setAccounts(providerAccountsFromReadings(readings));
      })
      .catch(() => {});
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
  // Something to send: words or photos. Until then, a running agent's button stops it.
  const typed = draft.trim().length > 0 || photos.length > 0;
  const canSend = online && typed && !sending && !drafts.attaching;
  const guess = suggestion && !typed && !waiting && !dismissed.has(suggestion.id) ? suggestion : undefined;

  /** `steer` stops the running turn so this message goes next, as the desktop's Steer does. */
  const send = async (steer = false) => {
    const text = draft.trim() || (photos.length > 0 ? "Look at these photos." : "");
    if (!text) return;
    if (photos.length > MAX_ATTACHMENTS) {
      onError(`A message takes up to ${MAX_ATTACHMENTS} photos. Remove some first.`);
      return;
    }
    setSending(steer ? "steer" : "queue");
    onError(undefined);
    if (holds) {
      const files = attachmentUploads(photos);
      const message = { text, ...(files.length > 0 ? { files } : {}) };
      if (await ask({ action: "hold", threadId: thread.threadId, message })) {
        setDraft("");
        drafts.clear();
      }
      setSending(undefined);
      return;
    }
    // Carrying on with this agent answers a failed switch, unless it still holds messages.
    if (waiting?.failed && waiting.held.length === 0) cancelSwitch();
    let context: string | undefined;
    if (movesChats && needsContext) {
      const answer = await link.switchAgent({ action: "context", threadId: thread.threadId });
      if (answer.error) {
        onError(answer.error);
        setSending(undefined);
        return;
      }
      context = answer.context;
    }
    const outcome = submit
      ? await submit({
          text,
          model,
          reasoningEffort,
          permissionMode,
          attachments: photos.length > 0 ? attachmentUploads(photos) : [],
          steer,
        })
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
            ...(photos.length > 0 ? { attachments: attachmentUploads(photos) } : {}),
            ...(steer ? { steer: true } : {}),
            ...(context ? { context } : {}),
          },
          "The message did not reach the desktop.",
        );
    setSending(undefined);
    if (outcome.ok) {
      setDraft("");
      drafts.clear();
    } else {
      onError(outcome.error);
    }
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
        <PhotoStrip photos={photos} attaching={drafts.attaching} onRemove={drafts.remove} />
        <TextInput
          accessibilityLabel={`Message to ${name}`}
          value={draft}
          onChangeText={setDraft}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          placeholder={
            photos.length > 0
              ? "Add a note for the photos…"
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
                label={canRun ? "Attach photos or send to several agents" : "Attach photos"}
                variant="plain"
                busy={drafts.attaching}
                disabled={!online || drafts.room === 0}
                {...(drafts.room === 0 ? { accessibilityHint: `A message takes up to ${MAX_ATTACHMENTS} photos` } : {})}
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
