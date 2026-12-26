import {
  distinctSecrets,
  type FoundSecret,
  findSecrets,
  ProjectId,
  SecretName,
  SecretSaveResult,
  secretHint,
  withSavedSecrets,
} from "@zli-v2/contracts";
import { type ClipboardEvent, type ReactNode, type RefObject, useEffect, useId, useRef, useState } from "react";

import { makeCommandId } from "../runtime/commandId.js";
import { isRemoteMachine } from "../runtime/machine.js";
import { useRuntime } from "../runtime/RuntimeProvider.js";
import { Button } from "../ui/Button.js";
import { Icon } from "../ui/Icon.js";

import "./pastedSecrets.css";

type TextBox = HTMLTextAreaElement | HTMLInputElement;
type HeldPaste = { id: number; text: string; found: FoundSecret[]; projectId: string | undefined };

let nextPaste = 0;

/** Puts text where the caret is, in place of what is selected. */
export function insertAtCaret(box: TextBox | null, draft: string, text: string): string {
  const start = Math.min(box?.selectionStart ?? draft.length, draft.length);
  const end = Math.min(box?.selectionEnd ?? draft.length, draft.length);
  // As a paste does, it stops at the most the box takes.
  const room = box && box.maxLength >= 0 ? Math.max(0, box.maxLength - draft.length + end - start) : text.length;
  return draft.slice(0, start) + text.slice(0, room) + draft.slice(end);
}

/** Holds back pastes with a key in them for the one text box inside, and says so above whatever it wraps. */
export function PasteGuard({
  projectId,
  value,
  onChange,
  children,
}: {
  /** Where a key can be saved. Left out where the text outlives a saved key, such as a buddy's notes. */
  projectId?: string | undefined;
  value: string;
  onChange(value: string): void;
  children: ReactNode;
}) {
  const box = useRef<TextBox | null>(null);
  // Read when the key is saved, which can be after more was typed.
  const latest = useRef({ value, onChange });
  latest.current = { value, onChange };
  const pastedSecrets = usePastedSecrets({
    projectId,
    box,
    onText: (pasted) => latest.current.onChange(insertAtCaret(box.current, latest.current.value, pasted)),
  });
  return (
    <>
      {pastedSecrets.notice}
      <div
        className="paste-guard"
        onPasteCapture={(event) => {
          const { target } = event;
          if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) return;
          box.current = target;
          pastedSecrets.hold(event as ClipboardEvent<TextBox>);
        }}
        // Some boxes take what is typed on Enter or on leaving them, which must wait for the paste.
        onBlurCapture={(event) => {
          if (pastedSecrets.holding) event.stopPropagation();
        }}
        onKeyDownCapture={(event) => {
          if (event.key !== "Enter" || !pastedSecrets.holding) return;
          if (!(event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement)) return;
          event.preventDefault();
          event.stopPropagation();
        }}
      >
        {children}
      </div>
    </>
  );
}

/**
 * Holds back a paste that has a key in it. A message goes to the agent and stays in the chat's history, so the person
 * picks first: save the key and send a code for it, or paste it after all. Until then it is only in this page's memory.
 */
export function usePastedSecrets({
  projectId,
  masked = false,
  box,
  onText,
}: {
  /** Where a key can be saved. Without one, the paste can only be let through or dropped. */
  projectId: string | undefined;
  /** The answer to a masked question, which goes to the agent but is not kept in the chat. */
  masked?: boolean;
  box: RefObject<TextBox | null>;
  /** Adds the text to the message, as if it had been pasted. */
  onText(text: string): void;
}) {
  const [held, setHeld] = useState<HeldPaste[]>([]);
  // A paste is for one project. A switch to another drops it, also when the person comes back.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the project changes.
  useEffect(() => setHeld([]), [projectId]);
  const first = held.find((paste) => paste.projectId === projectId);
  const shown = useRef(first);
  shown.current = first;
  const close = (id: number) => {
    setHeld((current) => current.filter((paste) => paste.id !== id));
    box.current?.focus();
  };
  return {
    /** Whether a paste waits for the person to pick. */
    holding: first !== undefined,
    /** Whether the paste was held back. */
    hold(event: ClipboardEvent<TextBox>): boolean {
      const text = event.clipboardData.getData("text/plain");
      const found = findSecrets(text);
      if (found.length === 0) return false;
      event.preventDefault();
      nextPaste += 1;
      const paste = { id: nextPaste, text, found, projectId };
      setHeld((current) => [...current, paste]);
      return true;
    },
    notice: first ? (
      <PastedSecretsNotice
        key={first.id}
        paste={first}
        projectId={isRemoteMachine() ? undefined : projectId}
        masked={masked}
        onText={(text) => {
          // Saving takes a moment, and the project may have been switched since.
          if (shown.current?.id !== first.id) return;
          onText(text);
          close(first.id);
        }}
        onCancel={() => close(first.id)}
      />
    ) : null,
  };
}

function PastedSecretsNotice({
  paste,
  projectId,
  masked,
  onText,
  onCancel,
}: {
  paste: HeldPaste;
  projectId: string | undefined;
  masked: boolean;
  onText(text: string): void;
  onCancel(): void;
}) {
  const { dispatch } = useRuntime();
  const id = useId();
  const [keys, setKeys] = useState(() => distinctSecrets(paste.found));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const several = keys.length > 1;

  const save = async () => {
    if (saving || !projectId) return;
    const wrong = keys.map(({ name }) => SecretName.safeParse(name)).find((result) => !result.success);
    if (wrong) {
      setError(wrong.error.issues[0]?.message ?? "Pick another name.");
      return;
    }
    setSaving(true);
    setError(undefined);
    try {
      const response = await dispatch({
        protocolVersion: 1,
        commandId: makeCommandId(),
        command: { type: "secrets.save", projectId: ProjectId.parse(projectId), secrets: keys },
      });
      if (!response?.accepted) {
        setError(response?.error.message ?? "ZLI's background service didn't answer. Restart ZLI, then try again.");
        return;
      }
      const { refs } = SecretSaveResult.parse(response.result);
      onText(withSavedSecrets(paste.text, paste.found, refs));
    } catch {
      // Whatever went wrong, its text must not show the key.
      setError("ZLI could not save it. Try again.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="pasted-secrets" aria-labelledby={`${id}-title`}>
      <p id={`${id}-title`} className="pasted-secrets-title" role="alert">
        <Icon name="lock" size={14} />
        {several ? `Your paste has ${keys.length} secrets in it` : "Your paste has a secret in it"}
      </p>
      <p className="pasted-secrets-note">
        {masked ? "The agent reads this answer." : "ZLI keeps what you write here, and agents read it."}
        {projectId
          ? " Save it encrypted instead, and agents in this project can run commands with it for 24 hours."
          : null}
      </p>
      <ul className="pasted-secrets-list">
        {keys.map(({ name, value }, index) => (
          <li key={value}>
            {projectId ? (
              <input
                aria-label={several ? `Name of secret ${index + 1}` : "Name of the secret"}
                value={name}
                spellCheck={false}
                autoComplete="off"
                maxLength={64}
                onChange={(event) => {
                  const next = event.target.value.toUpperCase();
                  setKeys((current) => current.map((key, at) => (at === index ? { ...key, name: next } : key)));
                }}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                  event.preventDefault();
                  void save();
                }}
              />
            ) : (
              <span>{name}</span>
            )}
            <span className="pasted-secrets-value">{secretHint(value)}</span>
          </li>
        ))}
      </ul>
      {error ? (
        <p className="composer-error" role="alert">
          <Icon name="alert" size={13} />
          {error}
        </p>
      ) : null}
      <div className="pasted-secrets-foot">
        <Button type="button" size="sm" disabled={saving} onClick={onCancel}>
          Cancel
        </Button>
        <Button type="button" size="sm" disabled={saving} onClick={() => onText(paste.text)}>
          Paste as text
        </Button>
        {projectId ? (
          <Button type="button" size="sm" variant="primary" loading={saving} onClick={() => void save()}>
            {several ? "Save secrets" : "Save secret"}
          </Button>
        ) : null}
      </div>
    </section>
  );
}
