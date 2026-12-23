import {
  heldText,
  reasoningHint,
  reasoningLabel,
  reasoningLevels,
  reasoningNoun,
  startingReasoningLevel,
  switchText,
} from "@zli-v2/client-runtime";
import type {
  ChatSwitchAction,
  PermissionMode,
  ProviderDiscovery,
  ThreadProjection,
  ThreadQueuedMessage,
} from "@zli-v2/contracts";
import { useEffect, useState } from "react";
import { Image, ScrollView, StyleSheet, Text, TextInput, useWindowDimensions, View } from "react-native";

import { useLink, useLinkSnapshot } from "../LinkContext.js";
import { attachmentUploads, type BoxContent, MAX_ATTACHMENTS, withHeld } from "../lib/attachments.js";
import { sendCommand } from "../lib/launch.js";
import { PERMISSIONS, permissionColor, permissionOption } from "../lib/permissions.js";
import { newId } from "../platform.js";
import { radius, space, TAP, type, usePalette } from "../theme.js";
import { Button, Chip, IconButton, Sheet, SheetOption, StopButton, Tappable } from "../ui/components.js";
import { Icon } from "../ui/Icon.js";
import { ModelMark, ProviderMark } from "../ui/ProviderMark.js";
import { pickPhotos, takePhoto } from "../ui/photos.js";

type SheetKind = "attach" | "model" | "reasoning" | "permission";

/** Unsent messages by chat, so one follows its chat to another agent, whose message box is a new one. */
const unsent = new Map<string, BoxContent>();

/**
 * The desktop composer on a phone: the message, then one row with + for photos, the Model, reasoning and
 * Permissions chips, and Send. A model, level or permission picked here goes with each message. Another agent
 * picked under Model takes the chat over once the reply is done.
 */
export function Composer({
  thread,
  agents,
  queued,
  context,
  name,
  provider,
  hasMessages,
  online,
  running,
  interrupting,
  onInterrupt,
  onError,
}: {
  thread: ThreadProjection;
  /** Other agents the chat can move to. */
  agents: readonly Extract<ProviderDiscovery, { status: "found" }>[];
  queued: readonly ThreadQueuedMessage[];
  /** Writes what the agent has to read before its first message, when it took the chat over. */
  context: (() => string | undefined) | undefined;
  name: string;
  provider: ProviderDiscovery | undefined;
  hasMessages: boolean;
  online: boolean;
  running: boolean;
  interrupting: boolean;
  onInterrupt: () => void;
  onError: (message: string | undefined) => void;
}) {
  const link = useLink();
  const palette = usePalette();
  const { height } = useWindowDimensions();
  const chat = thread.sessionId ?? thread.threadId;
  const [box, setBox] = useState<BoxContent>(() => unsent.get(chat) ?? { text: "", photos: [] });
  const { text: draft, photos } = box;
  useEffect(() => {
    if (box.text || box.photos.length > 0) unsent.set(chat, box);
    else unsent.delete(chat);
  }, [chat, box]);
  const [sending, setSending] = useState(false);
  const [attaching, setAttaching] = useState(false);
  const [focused, setFocused] = useState(false);
  const [sheet, setSheet] = useState<SheetKind>();
  const [model, setModel] = useState<string | undefined>(thread.model);
  const threadMode: PermissionMode = thread.permissionMode ?? "full-access";
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(threadMode);
  useEffect(() => setPermissionMode(threadMode), [threadMode]);

  const { switches } = useLinkSnapshot();
  const waiting = switches?.find(
    (change) => change.threadId === thread.threadId || change.startedThreadId === thread.threadId,
  );
  const switching = waiting?.running === true;
  // A level picked along with a switch to this agent holds from its first message.
  const [chosenReasoning, setChosenReasoning] = useState<string | null | undefined>(() =>
    waiting?.startedThreadId === thread.threadId ? waiting.reasoningEffort : undefined,
  );

  const models = provider?.status === "found" ? (provider.models ?? []) : [];
  const reasoning = reasoningLevels(models, model, thread.capabilities, provider);
  const noun = reasoningNoun(thread.provider);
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
  const permission = permissionOption(permissionMode) ?? PERMISSIONS[PERMISSIONS.length - 1];
  const room = Math.max(0, MAX_ATTACHMENTS - photos.length);
  const canSend = online && draft.trim().length > 0 && !sending && !attaching;

  /** Asks the desktop, which keeps the waiting switch. True when it did. */
  const ask = async (action: ChatSwitchAction): Promise<boolean> => {
    onError(undefined);
    const { error, held } = await link.switchAgent(action);
    if (error) onError(error);
    if (held?.length) setBox((current) => withHeld(current, held, newId));
    return error === undefined;
  };

  const switchTo = (
    entry: Extract<ProviderDiscovery, { status: "found" }>,
    next: string | undefined,
    level = reasoningEffort,
    mode = permissionMode,
  ) => {
    const offered = reasoningLevels(entry.models, next, {}, entry).levels;
    const kept = level && offered.includes(level) ? level : undefined;
    const label = next ? (entry.models?.find((candidate) => candidate.id === next)?.label ?? next) : undefined;
    void ask({
      action: "set",
      change: {
        threadId: thread.threadId,
        provider: entry.provider,
        label: [entry.displayName, label, kept ? reasoningLabel(kept) : undefined].filter(Boolean).join(" · "),
        ...(next ? { model: next } : {}),
        ...(kept ? { reasoningEffort: kept } : {}),
        ...(mode !== threadMode ? { permissionMode: mode } : {}),
      },
    });
  };
  const cancelSwitch = () => {
    if (waiting && !switching) void ask({ action: "cancel", threadId: thread.threadId });
  };
  const target = waiting && !switching ? agents.find((entry) => entry.provider === waiting.provider) : undefined;
  // While a switch waits the next message goes to the new agent, so its levels are the ones to pick from.
  const offered = target ? reasoningLevels(target.models, waiting?.model, {}, target) : reasoning;
  const offeredDefault = startingReasoningLevel(offered.levels) ?? offered.defaultLevel;
  const shownReasoning = target ? (waiting?.reasoningEffort ?? offeredDefault) : reasoningEffort;
  const reasoningShown = offered.levels.length > 0;
  const defaultReasoningLabel = offered.defaultLevel ? `Default (${reasoningLabel(offered.defaultLevel)})` : "Default";
  const pickReasoning = (level: string | null) => {
    setChosenReasoning(level);
    if (target) switchTo(target, waiting?.model, level ?? offeredDefault);
  };
  const pickPermission = (mode: PermissionMode) => {
    setPermissionMode(mode);
    if (target) switchTo(target, waiting?.model, waiting?.reasoningEffort, mode);
  };

  // Reasoning and permission go out with the next message. Picked during a reply, they say so.
  const busy = running || thread.status === "waiting";
  const sentPermission = queued.findLast((message) => message.permissionMode)?.permissionMode ?? threadMode;
  const sentReasoning =
    queued.findLast((message) => message.reasoningEffort)?.reasoningEffort ??
    thread.reasoningEffort ??
    startingReasoning;
  const permissionPicked = permissionSwitch && permissionMode !== sentPermission;
  const reasoningPicked = chosenReasoning !== undefined && reasoningEffort !== sentReasoning;
  const settingsPicked = busy && !waiting && (permissionPicked || reasoningPicked);
  const applyBlocked =
    !waiting && !permissionPicked && queued.length > 0
      ? "Queued messages go first, with the level they were sent with."
      : undefined;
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

  const send = async () => {
    const text = draft.trim();
    if (!text) return;
    if (photos.length > MAX_ATTACHMENTS) {
      onError(`A message takes up to ${MAX_ATTACHMENTS} photos. Remove some first.`);
      return;
    }
    setSending(true);
    if (waiting && !waiting.failed) {
      const files = attachmentUploads(photos);
      const message = { text, ...(files.length > 0 ? { files } : {}) };
      if (await ask({ action: "hold", threadId: thread.threadId, message })) setBox({ text: "", photos: [] });
      setSending(false);
      return;
    }
    // Carrying on with this agent answers a failed switch, unless it still holds messages.
    if (waiting?.failed && waiting.held.length === 0) cancelSwitch();
    onError(undefined);
    const earlier = context?.();
    const outcome = await sendCommand(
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
        ...(earlier ? { context: earlier } : {}),
      },
      "The message did not reach the desktop.",
    );
    setSending(false);
    if (outcome.ok) {
      unsent.delete(chat);
      setBox({ text: "", photos: [] });
    } else {
      onError(outcome.error);
    }
  };

  const attach = async (source: "library" | "camera") => {
    setSheet(undefined);
    setAttaching(true);
    onError(undefined);
    const outcome = source === "library" ? await pickPhotos(room, photos.length) : await takePhoto(photos.length);
    setAttaching(false);
    if ("error" in outcome) onError(outcome.error);
    else if (outcome.photos.length > 0)
      setBox((current) => ({ ...current, photos: [...current.photos, ...outcome.photos].slice(0, MAX_ATTACHMENTS) }));
  };

  return (
    <View
      style={[
        local.composer,
        {
          backgroundColor: focused ? palette.overlay : palette.raised,
          borderColor: focused ? palette.accent : palette.border,
        },
      ]}
    >
      {waiting || settingsPicked ? (
        <View style={[local.change, { borderBottomColor: palette.border }]}>
          <Text style={[local.changeText, { color: palette.text }]} accessibilityLiveRegion="polite">
            {waiting
              ? switchText(waiting, { running: switching, queued: queued.length > 0 })
              : `${[
                  permissionPicked ? permission?.label : undefined,
                  reasoningPicked
                    ? `${reasoningEffort ? reasoningLabel(reasoningEffort) : "Default"} ${noun.toLowerCase()}`
                    : undefined,
                ]
                  .filter(Boolean)
                  .join(" and ")} from your next message`}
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
      {photos.length > 0 || attaching ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={local.photos}
        >
          {photos.map((photo) => (
            <View key={photo.id} style={local.photo}>
              {photo.mimeType === "text/plain" ? (
                <View style={[local.thumb, local.file, { backgroundColor: palette.well }]}>
                  <Text style={[local.changeDetail, { color: palette.muted }]} numberOfLines={3}>
                    {photo.name}
                  </Text>
                </View>
              ) : (
                <Image
                  source={{ uri: photo.uri }}
                  style={[local.thumb, { backgroundColor: palette.well }]}
                  accessibilityLabel={photo.name}
                />
              )}
              <Tappable
                accessibilityRole="button"
                accessibilityLabel={`Remove ${photo.name}`}
                hitSlop={10}
                focusRadius={12}
                onPress={() =>
                  setBox((current) => ({
                    ...current,
                    photos: current.photos.filter((entry) => entry.id !== photo.id),
                  }))
                }
                style={[local.remove, { backgroundColor: palette.canvas, borderColor: palette.borderStrong }]}
              >
                <Icon name="x" size={13} color={palette.text} strokeWidth={2.25} />
              </Tappable>
            </View>
          ))}
          {attaching ? (
            <View
              style={[local.thumb, local.loading, { backgroundColor: palette.well }]}
              accessibilityLabel="Preparing photos"
            >
              <Icon name="image" size={20} color={palette.dim} />
            </View>
          ) : null}
        </ScrollView>
      ) : null}
      <TextInput
        accessibilityLabel={`Message to ${name}`}
        value={draft}
        onChangeText={(text) => setBox((current) => ({ ...current, text }))}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        placeholder={
          photos.length > 0
            ? "Say what to do with the photos"
            : running
              ? "Sends when this turn ends"
              : `Message ${name}`
        }
        placeholderTextColor={palette.dim}
        selectionColor={palette.accent}
        cursorColor={palette.accent}
        multiline
        style={[local.input, { color: palette.text }]}
      />
      <View style={local.footer}>
        <IconButton
          icon="plus"
          label="Attach photos"
          variant="plain"
          busy={attaching}
          disabled={!online || room === 0}
          {...(room === 0 ? { accessibilityHint: `A message takes up to ${MAX_ATTACHMENTS} photos` } : {})}
          onPress={() => setSheet("attach")}
        />
        <View style={[local.rule, { backgroundColor: palette.borderStrong }]} />
        {models.length > 0 || model || agents.length > 0 ? (
          <Chip
            label={modelLabel}
            dimLabel={!model}
            leading={<ModelMark id={model} label={modelLabel} size={16} color={palette.text} />}
            accessibilityLabel={`Model, ${modelLabel}`}
            {...((modelLocked || models.length === 0) && agents.length === 0
              ? {}
              : { onPress: () => setSheet("model") })}
          />
        ) : null}
        {reasoningShown ? (
          <Chip
            label={shownReasoning ? reasoningLabel(shownReasoning) : "Default"}
            dimLabel={!shownReasoning}
            leading={<Icon name="gauge" size={16} color={palette.text} />}
            accessibilityLabel={`${noun}, ${shownReasoning ? reasoningLabel(shownReasoning) : "Default"}`}
            onPress={() => setSheet("reasoning")}
          />
        ) : null}
        {permission ? (
          <Chip
            label={permission.label}
            leading={<Icon name={permission.icon} size={16} color={permissionColor(permission.mode, palette)} />}
            accessibilityLabel={`Permissions, ${permission.label}`}
            {...(permissionSwitch ? { onPress: () => setSheet("permission") } : {})}
          />
        ) : null}
        <View style={local.spacer} />
        {running ? (
          <StopButton
            label="Interrupt this turn"
            running={running}
            stopping={interrupting}
            disabled={!online}
            onPress={onInterrupt}
          />
        ) : null}
        <IconButton
          icon="arrowUp"
          label={running ? "Queue message" : "Send"}
          variant="primary"
          busy={sending}
          disabled={!canSend}
          onPress={() => void send()}
        />
      </View>

      <Sheet
        visible={sheet === "attach"}
        title="Attach photos"
        subtitle={`Up to ${room} more with this message. They are sent smaller, as JPEG.`}
        onClose={() => setSheet(undefined)}
      >
        <SheetOption
          icon="image"
          label="Photo library"
          description="Pick photos or screenshots from this phone."
          onPress={() => void attach("library")}
        />
        <SheetOption
          icon="camera"
          label="Take a photo"
          description="Use the camera, for a screen or a sketch."
          onPress={() => void attach("camera")}
        />
      </Sheet>

      <Sheet
        visible={sheet === "model"}
        title="Agent and model"
        subtitle={
          agents.length === 0
            ? "Used from the next message on."
            : busy
              ? "A model is used from the next message on. Another agent takes over when this reply is done."
              : "Used from the next message on. Another agent gets the conversation so far."
        }
        onClose={() => setSheet(undefined)}
      >
        <ScrollView style={{ maxHeight: height * 0.6 }}>
          <SheetOption
            leading={<ModelMark id={undefined} size={20} color={palette.muted} />}
            label="Default model"
            description={`Whatever ${provider?.displayName ?? name} uses unless told otherwise.`}
            checked={model === undefined}
            disabled={modelLocked}
            onPress={() => {
              cancelSwitch();
              setModel(undefined);
              setSheet(undefined);
            }}
          />
          {models.map((candidate) => (
            <SheetOption
              key={candidate.id}
              leading={<ModelMark id={candidate.id} label={candidate.label} size={20} color={palette.text} />}
              label={candidate.label}
              checked={candidate.id === model}
              disabled={modelLocked}
              onPress={() => {
                cancelSwitch();
                setModel(candidate.id);
                setSheet(undefined);
              }}
            />
          ))}
          {agents.map((entry) => (
            <View key={entry.provider}>
              <Text style={[local.agentHead, { color: palette.muted }]} accessibilityRole="header">
                {entry.displayName}
              </Text>
              {[undefined, ...(entry.models ?? [])].map((candidate) => (
                <SheetOption
                  key={candidate?.id ?? "default"}
                  leading={
                    candidate ? (
                      <ModelMark id={candidate.id} label={candidate.label} size={20} color={palette.text} />
                    ) : (
                      <ProviderMark provider={entry.provider} size={20} color={palette.text} />
                    )
                  }
                  label={candidate?.label ?? "Default model"}
                  checked={waiting?.provider === entry.provider && waiting.model === candidate?.id}
                  disabled={switching}
                  onPress={() => {
                    switchTo(entry, candidate?.id);
                    setSheet(undefined);
                  }}
                />
              ))}
            </View>
          ))}
        </ScrollView>
      </Sheet>

      <Sheet
        visible={sheet === "reasoning"}
        title={noun}
        subtitle={`${thread.provider === "claude-code" ? "How hard Claude works on each answer." : "How long the model thinks before it answers."} Used from the next message on.`}
        onClose={() => setSheet(undefined)}
      >
        <ScrollView style={{ maxHeight: height * 0.6 }}>
          <SheetOption
            label={defaultReasoningLabel}
            description="The model's own level."
            checked={shownReasoning === undefined}
            onPress={() => {
              pickReasoning(null);
              setSheet(undefined);
            }}
          />
          {offered.levels.map((level) => {
            const hint = reasoningHint(level);
            return (
              <SheetOption
                key={level}
                label={reasoningLabel(level)}
                {...(hint ? { description: `${hint}.` } : {})}
                checked={level === shownReasoning}
                onPress={() => {
                  pickReasoning(level);
                  setSheet(undefined);
                }}
              />
            );
          })}
        </ScrollView>
      </Sheet>

      <Sheet
        visible={sheet === "permission"}
        title="Permissions"
        subtitle="Applies from the next message on."
        onClose={() => setSheet(undefined)}
      >
        {PERMISSIONS.map((option) => (
          <SheetOption
            key={option.mode}
            leading={<Icon name={option.icon} size={20} color={permissionColor(option.mode, palette)} />}
            label={option.label}
            description={option.description}
            checked={option.mode === permissionMode}
            onPress={() => {
              pickPermission(option.mode);
              setSheet(undefined);
            }}
          />
        ))}
      </Sheet>
    </View>
  );
}

const local = StyleSheet.create({
  composer: {
    paddingHorizontal: space.xs + 2,
    paddingTop: space.xs,
    paddingBottom: space.xs,
    borderRadius: radius.composer,
    borderWidth: StyleSheet.hairlineWidth,
    shadowColor: "#000",
    shadowOpacity: 0.25,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 6 },
    elevation: 6,
  },
  change: {
    gap: space.xs,
    paddingHorizontal: space.md,
    paddingTop: space.sm,
    paddingBottom: space.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  changeText: { ...type.footnote },
  changeDetail: { ...type.caption },
  changeActions: { flexDirection: "row", flexWrap: "wrap", gap: space.sm },
  agentHead: { ...type.footnote, fontWeight: "600", paddingHorizontal: space.lg, paddingTop: space.lg },
  photos: { gap: space.sm, paddingHorizontal: space.sm, paddingTop: space.sm + 2, paddingBottom: space.xs },
  photo: { paddingTop: 6, paddingRight: 6 },
  thumb: { width: 64, height: 64, borderRadius: radius.sm + 2 },
  file: { justifyContent: "center", padding: space.xs },
  loading: { alignItems: "center", justifyContent: "center", marginTop: 6 },
  remove: {
    position: "absolute",
    top: 0,
    right: 0,
    width: 24,
    height: 24,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  input: {
    minHeight: TAP,
    maxHeight: 160,
    paddingHorizontal: space.md,
    paddingTop: 11,
    paddingBottom: 6,
    ...type.body,
  },
  footer: { flexDirection: "row", alignItems: "center", gap: 2 },
  rule: { width: StyleSheet.hairlineWidth, height: 18, marginHorizontal: space.xs },
  spacer: { flex: 1, minWidth: space.xs },
});
