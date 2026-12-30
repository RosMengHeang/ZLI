import {
  distinctSecrets,
  type FoundSecret,
  insertedSecrets,
  SecretSaveResult,
  secretHint,
  withSavedSecrets,
} from "@zli-v2/contracts";
import { useEffect, useRef, useState } from "react";
import { StyleSheet, Text, View } from "react-native";

import { useLink, useMachine } from "../LinkContext.js";
import { sendCommand } from "../lib/launch.js";
import { radius, space, type, usePalette } from "../theme.js";
import { Button } from "./components.js";

/** `before` is the box's text without the paste. */
type HeldPaste = { before: string; text: string; found: FoundSecret[]; projectId: string | undefined };

/**
 * Holds back a paste that has a key in it, as the desktop does: a message goes to the agent and stays in the chat's
 * history. A phone reports a paste only as the box's new text, so the box keeps its old text until the person picks,
 * and takes no typing meanwhile.
 */
export function usePastedSecrets({
  draft,
  setDraft,
  projectId: project,
  masked = false,
  online,
}: {
  draft: string;
  setDraft: (text: string) => void;
  /** Where a key can be saved. Without one, the paste can only be let through or dropped. */
  projectId: string | undefined;
  /** The answer to a masked question, which goes to the agent but is not kept in the chat. */
  masked?: boolean;
  online: boolean;
}) {
  // The desktop does not pass secrets on from a phone to another computer.
  const projectId = useMachine() ? undefined : project;
  const [paste, setHeld] = useState<HeldPaste>();
  // A queued message taken back to edit also fills the box. Letting the paste in after that would overwrite it.
  // It is for one project, too. A switch to another drops it, also when the person comes back.
  const held = paste?.before === draft && paste.projectId === projectId ? paste : undefined;
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the project changes.
  useEffect(() => setHeld(undefined), [projectId]);
  const live = useRef(held);
  live.current = held;
  return {
    holding: held !== undefined,
    /** Forgets the held paste, for a box that closes. */
    drop: () => setHeld(undefined),
    onChangeText(text: string) {
      if (held) return;
      const found = insertedSecrets(draft, text);
      if (found.length > 0) setHeld({ before: draft, text, found, projectId });
      else setDraft(text);
    },
    notice: held ? (
      <PastedSecretsNotice
        paste={held}
        projectId={projectId}
        masked={masked}
        online={online}
        onText={(text) => {
          // Saving takes a moment, and the box may have been filled with something else since.
          if (live.current !== held) return;
          setDraft(text);
          setHeld(undefined);
        }}
        onCancel={() => setHeld(undefined)}
      />
    ) : null,
  };
}

function PastedSecretsNotice({
  paste,
  projectId,
  masked,
  online,
  onText,
  onCancel,
}: {
  paste: HeldPaste;
  projectId: string | undefined;
  masked: boolean;
  online: boolean;
  onText: (text: string) => void;
  onCancel: () => void;
}) {
  const link = useLink();
  const palette = usePalette();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const secrets = distinctSecrets(paste.found);
  const several = secrets.length > 1;

  const save = async () => {
    setSaving(true);
    setError(undefined);
    const outcome = await sendCommand(
      link,
      { type: "secrets.save", projectId, secrets },
      "ZLI could not save it. Try again.",
    );
    setSaving(false);
    if (!outcome.ok) {
      setError(outcome.error);
      return;
    }
    const saved = SecretSaveResult.safeParse(outcome.result);
    if (saved.success && saved.data.refs.length === secrets.length)
      onText(withSavedSecrets(paste.text, paste.found, saved.data.refs));
    else setError("Update ZLI on the computer to save secrets from the phone.");
  };

  return (
    <View
      accessibilityLiveRegion="polite"
      style={[local.box, { backgroundColor: palette.well, borderColor: palette.tones.amber.ink }]}
    >
      <Text accessibilityRole="header" style={[local.title, { color: palette.text }]}>
        {several ? `Your paste has ${secrets.length} secrets in it` : "Your paste has a secret in it"}
      </Text>
      <Text style={[local.note, { color: palette.muted }]}>
        {masked ? "The agent reads this answer." : "ZLI keeps what you write here, and agents read it."}
        {projectId
          ? " Save it encrypted on the computer instead, and agents in this project can run commands with it for 24 hours."
          : null}
      </Text>
      {secrets.map(({ name, value }) => (
        <Text key={value} style={[local.note, { color: palette.text }]}>
          {name} {secretHint(value)}
        </Text>
      ))}
      {error ? (
        <Text accessibilityRole="alert" style={[local.note, { color: palette.tones.red.ink }]}>
          {error}
        </Text>
      ) : null}
      <View style={local.actions}>
        {projectId ? (
          <Button
            label={several ? "Save secrets" : "Save secret"}
            variant="primary"
            busy={saving}
            disabled={!online}
            onPress={() => void save()}
          />
        ) : null}
        <Button label="Paste as text" disabled={saving} onPress={() => onText(paste.text)} />
        <Button label="Cancel" variant="quiet" disabled={saving} onPress={onCancel} />
      </View>
    </View>
  );
}

const local = StyleSheet.create({
  box: { gap: space.xs + 2, margin: space.sm, padding: space.md, borderWidth: 1, borderRadius: radius.md },
  title: { ...type.body, fontWeight: "600" },
  note: { ...type.caption },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: space.sm, paddingTop: space.xs },
});
