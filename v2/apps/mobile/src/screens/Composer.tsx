import { reasoningLevels, startingReasoningLevel } from "@zli-v2/client-runtime";
import type { PermissionMode, ProviderDiscovery, ThreadProjection } from "@zli-v2/contracts";
import { useEffect, useState } from "react";
import { StyleSheet, TextInput, View } from "react-native";

import { useLink } from "../LinkContext.js";
import { attachmentUploads, MAX_ATTACHMENTS } from "../lib/attachments.js";
import { useDraft } from "../lib/drafts.js";
import { type CommandOutcome, sendCommand } from "../lib/launch.js";
import type { SideQuestion } from "../lib/sideChat.js";
import { usePrefs } from "../PrefsContext.js";
import { newId } from "../platform.js";
import { radius, space, TAP, type, usePalette } from "../theme.js";
import { PasteImageButton, PhotoStrip, useClipboardImage, usePhotoDrafts } from "../ui/AttachPhotos.js";
import { IconButton } from "../ui/components.js";
import { ModelChip, ModelPicker } from "../ui/ModelPicker.js";

/**
 * The desktop composer on a phone: the message, then one row with + for photos, one Model chip (model, reasoning
 * and permissions), and Send. While the agent works and nothing is typed, Send's place holds a red Stop.
 */
export function Composer({
  thread,
  name,
  draftKey = thread.threadId,
  placeholder = `Message ${name}`,
  provider,
  hasMessages,
  online,
  running,
  interrupting,
  onInterrupt,
  onError,
  submit,
}: {
  thread: ThreadProjection;
  name: string;
  /** What the unsent words are kept under, when that is not this chat. */
  draftKey?: string;
  placeholder?: string;
  provider: ProviderDiscovery | undefined;
  hasMessages: boolean;
  online: boolean;
  running: boolean;
  interrupting: boolean;
  onInterrupt: () => void;
  onError: (message: string | undefined) => void;
  /** Sends the message some other way than to this chat. */
  submit?: (question: SideQuestion) => Promise<CommandOutcome>;
}) {
  const link = useLink();
  const palette = usePalette();
  const [draft, setDraft] = useDraft(draftKey);
  const drafts = usePhotoDrafts(onError);
  const [sending, setSending] = useState<"queue" | "steer">();
  const [focused, setFocused] = useState(false);
  const [picking, setPicking] = useState(false);
  const [model, setModel] = useState<string | undefined>(thread.model);
  const threadMode: PermissionMode = thread.permissionMode ?? "full-access";
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(threadMode);
  useEffect(() => setPermissionMode(threadMode), [threadMode]);
  const clipboardImage = useClipboardImage(focused);

  const [chosenReasoning, setChosenReasoning] = useState<string | null>();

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
  // While the agent works, Send does what the person picked in Settings; the other button does the rest.
  const steerFirst = usePrefs().prefs.whileWorking === "steer";
  // Something to send: words or photos. Until then, a running agent's button stops it.
  const typed = draft.trim().length > 0 || photos.length > 0;
  const canSend = online && typed && !sending && !drafts.attaching;

  /** `steer` stops the running turn so this message goes next, as the desktop's Steer does. */
  const send = async (steer = false) => {
    const text = draft.trim() || (photos.length > 0 ? "Look at these photos." : "");
    if (!text) return;
    setSending(steer ? "steer" : "queue");
    onError(undefined);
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
      {clipboardImage && drafts.room > 0 ? (
        <PasteImageButton onPress={drafts.paste} disabled={!online || drafts.attaching} />
      ) : null}
      <View
        style={[
          local.composer,
          { backgroundColor: palette.surface, borderColor: focused ? palette.borderStrong : palette.border },
        ]}
      >
        <PhotoStrip photos={photos} attaching={drafts.attaching} onRemove={drafts.remove} />
        <TextInput
          accessibilityLabel={`Message to ${name}`}
          value={draft}
          onChangeText={setDraft}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          placeholder={
            photos.length > 0
              ? "Say what to do with the photos"
              : running
                ? steerFirst
                  ? "Steer now, or queue for after this turn"
                  : "Queue for after this turn, or steer now"
                : placeholder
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
            busy={drafts.attaching}
            disabled={!online || drafts.room === 0}
            {...(drafts.room === 0 ? { accessibilityHint: `A message takes up to ${MAX_ATTACHMENTS} photos` } : {})}
            onPress={drafts.openSheet}
          />
          <View style={[local.rule, { backgroundColor: palette.borderStrong }]} />
          <View style={local.chips}>
            <ModelChip
              model={model}
              label={modelLabel}
              levels={reasoning.levels}
              effort={reasoningEffort}
              permission={permissionMode}
              onPress={() => setPicking(true)}
            />
          </View>
          {running && typed ? (
            <IconButton
              icon={steerFirst ? "queue" : "steer"}
              label={steerFirst ? "Queue for after this turn" : "Steer: stop this turn and send the message now"}
              variant="plain"
              busy={sending === (steerFirst ? "queue" : "steer")}
              disabled={!canSend}
              onPress={() => void send(!steerFirst)}
            />
          ) : null}
          {running && !typed ? (
            // While the agent works and nothing is typed, the send button's place holds one red Stop.
            <IconButton
              icon="stop"
              label="Stop this turn"
              variant="danger"
              busy={interrupting}
              disabled={!online}
              onPress={onInterrupt}
            />
          ) : (
            <IconButton
              icon={running && steerFirst ? "steer" : "arrowUp"}
              label={running ? (steerFirst ? "Steer: send now" : "Queue message") : "Send"}
              variant="primary"
              busy={sending === (running && steerFirst ? "steer" : "queue")}
              disabled={!canSend}
              onPress={() => void send(running && steerFirst)}
            />
          )}
        </View>
      </View>

      {drafts.sheet}
      <ModelPicker
        visible={picking}
        onClose={() => setPicking(false)}
        providers={provider?.status === "found" ? [provider] : []}
        value={{ provider: thread.provider, model }}
        onModel={modelLocked ? undefined : (next) => setModel(next.model)}
        modelNote={
          modelLocked
            ? `${name} keeps its model for the whole chat. Start a new chat for another one.`
            : "Used from your next message on."
        }
        levels={reasoning.levels}
        defaultLevel={reasoning.defaultLevel}
        effort={reasoningEffort}
        onEffort={setChosenReasoning}
        permission={permissionMode}
        onPermission={permissionSwitch ? setPermissionMode : undefined}
        permissionNote={`${name} keeps the permissions it started with.`}
      />
    </View>
  );
}

const local = StyleSheet.create({
  wrap: { gap: space.sm },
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
  chips: { flex: 1, minWidth: 0, flexDirection: "row", overflow: "hidden" },
});
