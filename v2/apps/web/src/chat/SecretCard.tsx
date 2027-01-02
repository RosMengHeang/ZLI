import {
  MAX_SECRET_LENGTH,
  SecretRequestPayload as Payload,
  type SecretRequestPayload,
  type ThreadRequestProjection,
} from "@zli-v2/contracts";
import { useId, useState } from "react";

import { openExternalLink } from "../review/links.js";
import { makeCommandId } from "../runtime/commandId.js";
import { useRuntime } from "../runtime/RuntimeProvider.js";
import { Button, cx, IconButton } from "../ui/Button.js";
import { Icon } from "../ui/Icon.js";
import { DockShape } from "../ui/StepDock.js";
import { type AskingChat, type RequestAsker, RequestBody, RequestHead, type RequestPosition } from "./RequestFrame.js";

type SecretCardProps = {
  request: ThreadRequestProjection;
  provider: string;
  displayName: string;
  buddy?: RequestAsker["buddy"];
  /** The chat that asks, when the card shows outside of it. */
  chat?: AskingChat | undefined;
  position?: RequestPosition | undefined;
};

/** An agent asks for a secret. The value goes straight to the runtime's sealed store, never into the chat. */
export function SecretCard({ request, ...asker }: SecretCardProps) {
  const payload = Payload.safeParse(request.payload);
  if (!payload.success) return null;
  return <SecretForm request={request} secret={payload.data.secret} {...asker} />;
}

function SecretForm({
  request,
  secret,
  provider,
  displayName,
  buddy,
  chat,
  position,
}: SecretCardProps & { secret: SecretRequestPayload["secret"] }) {
  const { bridge, dispatch } = useRuntime();
  const id = useId();
  const [value, setValue] = useState("");
  const [shown, setShown] = useState(false);
  const [keep, setKeep] = useState(false);
  const [busy, setBusy] = useState<"save" | "decline">();
  const [error, setError] = useState<string>();
  const ready = value.trim().length > 0;

  const answer = async (kind: "save" | "decline") => {
    if (busy || (kind === "save" && !ready)) return;
    setBusy(kind);
    setError(undefined);
    try {
      const response = await dispatch({
        protocolVersion: 1,
        commandId: makeCommandId(),
        command: {
          type: "secrets.answer",
          threadId: request.threadId,
          requestId: request.requestId,
          ...(kind === "save" ? { value, keep } : {}),
        },
      });
      if (!response) setError("ZLI's background service didn't answer. Restart ZLI, then try again.");
      else if (!response.accepted) setError(response.error.message);
      // Kept when saving fails, so it need not be pasted again.
      else setValue("");
    } catch {
      // Whatever went wrong, its text must not show the secret.
      setError(
        value.length > MAX_SECRET_LENGTH ? "That is too long for a secret." : "ZLI could not save it. Try again.",
      );
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <section
      className="step-dock chat-request is-question"
      aria-label="Secret request"
      aria-describedby={`${id}-title`}
    >
      <DockShape />
      <RequestHead
        id={`${id}-title`}
        asker={{ provider, buddy }}
        chat={chat}
        title={
          <>
            <strong>{buddy?.name ?? displayName}</strong> needs a secret
          </>
        }
        position={position}
      />
      <form
        className="chat-request-form"
        onSubmit={(event) => {
          event.preventDefault();
          void answer("save");
        }}
      >
        <RequestBody
          answers={
            <>
              {error ? (
                <p className="chat-request-note is-error" role="alert">
                  {error}
                </p>
              ) : null}
              <div className="chat-request-main">
                <Button
                  type="button"
                  variant="secondary"
                  className="chat-request-choice"
                  loading={busy === "decline"}
                  disabled={busy === "save"}
                  onClick={() => void answer("decline")}
                >
                  Decline
                </Button>
                <Button
                  type="submit"
                  variant="primary"
                  className="chat-request-choice"
                  loading={busy === "save"}
                  disabled={!ready || busy === "decline"}
                >
                  Save secret
                </Button>
              </div>
            </>
          }
        >
          <div className="chat-secret">
            <label className="chat-secret-name" htmlFor={`${id}-value`}>
              {secret.name}
            </label>
            <p className="chat-secret-reason">{secret.reason}</p>
            {secret.url ? (
              <button
                type="button"
                className="chat-secret-link"
                title={secret.url}
                onClick={() => void openExternalLink(bridge, secret.url ?? "").then(setError)}
              >
                Get it from {new URL(secret.url).host}
                <Icon name="arrowUpRight" size={12} />
              </button>
            ) : null}
            <div className="chat-secret-field">
              <Icon name="lock" size={14} />
              {/* A text area keeps the line breaks of a pasted key file, which a password field drops. */}
              <textarea
                id={`${id}-value`}
                className={cx(!shown && "is-masked")}
                rows={1}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                placeholder="Paste the secret"
                aria-describedby={`${id}-note`}
                value={value}
                onChange={(event) => setValue(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
                  event.preventDefault();
                  void answer("save");
                }}
              />
              <IconButton
                label={shown ? "Hide the secret" : "Show the secret"}
                icon={shown ? "eyeOff" : "eye"}
                size="xs"
                aria-pressed={shown}
                onClick={() => setShown(!shown)}
              />
            </div>
            <label className="chat-secret-keep">
              <input type="checkbox" checked={keep} onChange={(event) => setKeep(event.target.checked)} />
              Keep for this project. Otherwise ZLI deletes it after 24 hours.
            </label>
            <p id={`${id}-note`} className="chat-secret-note">
              Saved encrypted and kept out of the chat. Agents in this project can run commands with it.
              {secret.envFile ? ` They can also write it to ${secret.envFile}, where it stays unencrypted.` : null}
            </p>
          </div>
        </RequestBody>
      </form>
    </section>
  );
}
