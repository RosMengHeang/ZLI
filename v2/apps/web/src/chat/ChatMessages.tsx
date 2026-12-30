import { type SubAgentRecipient, type ThreadMessageProjection, withoutRoutes } from "@zli-v2/contracts";
import { memo, type ReactNode, useEffect, useMemo, useState } from "react";

import type { FileLinks } from "../files/FileIndex.js";
import { useCopyFeedback } from "../review/links.js";
import { IconButton } from "../ui/Button.js";
import { Icon } from "../ui/Icon.js";
import { type MatrixState, WorkingMatrix } from "../ui/WorkingMatrix.js";
import { AttachedContextTags } from "./AttachedContextTags.js";
import { splitAttachedContext } from "./attachedContext.js";
import { fileName, splitAttachedFiles } from "./attachedFiles.js";
import { ChatImage, isImagePath } from "./ChatImage.js";
import { mentionedSkills } from "./composerTriggers.js";
import { FileBadge } from "./FileBadge.js";
import { liveness } from "./liveStatus.js";
import { Markdown } from "./Markdown.js";
import { MessageText } from "./modelMentions.js";
import { CitationContext, citationsFor, type Source, SourcesRow } from "./Sources.js";
import { relayedWords } from "./subAgentMessages.js";
import { elapsedLabel } from "./WorkLog.js";

/* The chat's messages and its working line, shared by the main chat and the side question. */

/**
 * Mounted for as long as the agent works. The time counts from when the turn started, or, before the
 * turn is known, from the moment the message went out.
 */
export function WorkingStatus({
  label,
  live,
  state: given,
  since,
  lastOutputAt,
  connected = true,
  onStop,
}: {
  label: string;
  live: boolean;
  /** What the agent is doing, for its mark. Without it the mark says only what `live` and the label prove. */
  state?: MatrixState | undefined;
  since?: string | undefined;
  /** When the agent last wrote anything, so a long silence can be named instead of looking like progress. */
  lastOutputAt?: string | undefined;
  /** Whether ZLI's background service can be reached. Without it nothing about the agent is known. */
  connected?: boolean | undefined;
  onStop?: (() => void) | undefined;
}) {
  const [mountedAt] = useState(() => Date.now());
  const [now, setNow] = useState(mountedAt);
  const sinceAt = since ? Date.parse(since) : Number.NaN;
  const startedAt = Number.isFinite(sinceAt) ? Math.min(sinceAt, now) : mountedAt;
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);
  const quiet = liveness({ connected, lastOutputAt, now });
  // Not live means a tool runs or the agent waits for the person, and only a waiting agent has no last output.
  const state =
    given ??
    (live ? (label === "Working" ? "working" : "thinking") : lastOutputAt === undefined ? "waiting" : "working");
  const waiting = state === "waiting";
  // Heard once when the work starts and again when the person is needed. The steps in between are only shown.
  const [heard, setHeard] = useState({ waiting, label });
  if (heard.waiting !== waiting) setHeard({ waiting, label });
  return (
    <p className="chat-working has-matrix">
      <WorkingMatrix state={quiet?.kind === "offline" ? "idle" : state} size="md" />
      <span className="sr-only" role="status">
        {heard.label}
      </span>
      <span className="chat-working-time">{elapsedLabel(now - startedAt)}</span>
      <StepWords text={label} className={`chat-working-label${live && !quiet ? " shimmer-text" : ""}`} />
      {quiet?.kind === "offline" ? (
        <span
          className="chat-working-note is-offline"
          title="Nothing from the agent can arrive until ZLI reconnects, so whether it is still working can't be seen."
        >
          Can't reach ZLI's background service. Reconnecting
        </span>
      ) : quiet?.kind === "quiet" ? (
        <>
          <span
            className="chat-working-note"
            title="Its process hasn't exited, so ZLI leaves it running. Long builds and tests are often quiet. Stop it if it looks stuck."
          >
            No output for {quiet.minutes} min
          </span>
          {onStop ? (
            <button type="button" className="chat-working-action" onClick={onStop}>
              Stop
            </button>
          ) : null}
        </>
      ) : null}
    </p>
  );
}

/**
 * The words for the current step. A new step's words rise into place; words that only grow, as a line of thought
 * does while it streams, change where they stand.
 */
function StepWords({ text, className }: { text: string; className: string }) {
  const [shown, setShown] = useState({ text, step: 0 });
  if (shown.text !== text)
    setShown({ text, step: shown.step + (text.startsWith(shown.text) || shown.text.startsWith(text) ? 0 : 1) });
  return (
    <span className={className}>
      <span key={shown.step} className="chat-working-words">
        {text}
      </span>
    </span>
  );
}

/** Past this, a sent message shows its start and opens on request, so a pasted log does not fill the chat. */
const LONG_MESSAGE_LINES = 14;
const LONG_MESSAGE_CHARS = 1_400;

export const UserMessage = memo(function UserMessage({
  message,
  links,
  onEdit,
  onJumpToMessage,
}: {
  message: ThreadMessageProjection;
  links: FileLinks | undefined;
  onEdit?: ((message: ThreadMessageProjection) => void) | undefined;
  onJumpToMessage?: ((messageId: string) => void) | undefined;
}) {
  const typed = splitAttachedFiles(message.text);
  // What "#", "@", and "$" chips added shows as tags, not as typed words. Copy still takes all of it.
  const attached = splitAttachedContext(typed.text);
  const said = attached.body;
  const skills = new Set(attached.skills);
  const named = mentionedSkills(said, skills);
  const uploads = message.attachments ?? [];
  const [copyState, copy] = useCopyFeedback();
  const [expanded, setExpanded] = useState(false);
  const long = said.length > LONG_MESSAGE_CHARS || said.split("\n").length > LONG_MESSAGE_LINES;
  const files = [...new Set([...typed.paths, ...attached.files])].map((path) => ({
    path,
    location: links?.resolve(path),
  }));
  const pictures = files.flatMap((file) =>
    file.location && isImagePath(file.location.path) ? [file.location.path] : [],
  );
  const sentPictures = uploads.filter((attachment) => attachment.mimeType !== "text/plain");
  const sentFiles = uploads.filter((attachment) => attachment.mimeType === "text/plain");
  return (
    <article
      className={`chat-message chat-message-user${message.steered ? " is-steered" : ""}`}
      data-turn={message.messageId}
      data-citation-message={message.messageId}
      data-citation-role="user"
    >
      {message.steered ? (
        <span className="chat-message-steered" data-citation-ignore="true">
          <Icon name="steer" size={12} />
          Steered mid-turn
        </span>
      ) : null}
      <span className="chat-message-actions" data-citation-ignore="true">
        {onEdit && said ? (
          <IconButton
            label="Edit message"
            tooltip="Edit and send again"
            icon="pencil"
            size="xs"
            iconSize={12}
            onClick={() => onEdit(message)}
          />
        ) : null}
        {typed.text ? (
          <IconButton
            label="Copy message"
            tooltip={copyState === "copied" ? "Copied" : copyState === "failed" ? "Copy failed" : "Copy message"}
            icon={copyState === "copied" ? "check" : "copy"}
            size="xs"
            iconSize={12}
            onClick={() => copy(typed.text)}
          />
        ) : null}
      </span>
      {pictures.length > 0 || sentPictures.length > 0 ? (
        <div className="chat-attachment-pictures">
          {sentPictures.map((attachment) => (
            <ChatImage
              key={attachment.path}
              source={{ attachment: attachment.path, threadId: message.threadId, name: attachment.name }}
            />
          ))}
          {pictures.map((path) => (
            <ChatImage key={path} source={{ path }} />
          ))}
        </div>
      ) : null}
      {sentFiles.length > 0 || files.length > 0 ? (
        <ul className="chat-attachments" aria-label="Attachments">
          {sentFiles.map((attachment) => (
            <li key={attachment.path} title={attachment.name}>
              <span
                className={`file-badge is-sm ${attachment.mimeType === "text/plain" ? "is-doc" : "is-media"}`}
                aria-hidden="true"
              >
                <Icon name={attachment.mimeType === "text/plain" ? "fileText" : "image"} size={11} />
              </span>
              <span className="chat-attachment-name">{attachment.name}</span>
            </li>
          ))}
          {files.map(({ path, location }) => {
            const label = (
              <>
                <FileBadge path={path} size="sm" />
                <span className="chat-attachment-name">{fileName(path)}</span>
              </>
            );
            return location && links ? (
              <li key={path} className="is-link">
                <button type="button" title={`Open ${location.path}`} onClick={() => links.open(location)}>
                  {label}
                </button>
              </li>
            ) : (
              <li key={path} title={path}>
                {label}
              </li>
            );
          })}
        </ul>
      ) : null}
      {said ? (
        <p className={long && !expanded ? "is-clamped" : undefined}>
          <MessageText text={said} skills={skills} />
        </p>
      ) : null}
      {long ? (
        <button
          type="button"
          className="chat-message-more"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? "Show less" : "Show all"}
        </button>
      ) : null}
      <AttachedContextTags
        attachments={attached.attachments}
        skills={attached.skills.filter((name) => !named.includes(name))}
        onJumpToMessage={onJumpToMessage}
      />
    </article>
  );
});

/** What the person wrote on a sub-agent's page: one line in the main chat, since the page has the conversation. */
export function SubAgentRelay({
  message,
  recipient,
  onOpen,
}: {
  message: ThreadMessageProjection;
  recipient: SubAgentRecipient;
  onOpen?: (() => void) | undefined;
}) {
  const words = withoutRoutes(relayedWords(message.text, recipient));
  return (
    <button
      type="button"
      className="chat-relay"
      data-turn={message.messageId}
      title={words}
      aria-label={`To ${recipient.name}: ${words}`}
      disabled={!onOpen}
      onClick={onOpen}
    >
      <Icon name="bot" size={12} />
      <span className="chat-relay-name">To {recipient.name}</span>
      <span className="chat-relay-words">{words}</span>
    </button>
  );
}

export const AssistantMessage = memo(function AssistantMessage({
  message,
  links,
  reply,
  sources,
  workedFor,
  onBranch,
  onRegenerate,
  actions,
}: {
  message: ThreadMessageProjection;
  links: FileLinks | undefined;
  reply: string | undefined;
  sources?: readonly Source[] | undefined;
  workedFor?: string | undefined;
  onBranch?: (() => void) | undefined;
  onRegenerate?: (() => void) | undefined;
  /** More actions after Copy, on a finished reply. */
  actions?: ReactNode;
}) {
  const [copyState, copy] = useCopyFeedback();
  const citations = useMemo(() => (sources ? citationsFor(sources) : undefined), [sources]);
  return (
    <article
      className="chat-message chat-message-assistant"
      data-citation-message={message.messageId}
      data-citation-role="assistant"
    >
      <CitationContext.Provider value={citations}>
        <Markdown text={message.text} links={links} showMedia />
      </CitationContext.Provider>
      {reply && sources?.length ? <SourcesRow sources={sources} /> : null}
      {reply ? (
        <div className="chat-reply-foot" data-citation-ignore="true">
          <IconButton
            label="Copy reply"
            tooltip={copyState === "copied" ? "Copied" : copyState === "failed" ? "Copy failed" : "Copy reply"}
            icon={copyState === "copied" ? "check" : "copy"}
            size="xs"
            iconSize={12}
            onClick={() => copy(reply)}
          />
          {onBranch ? (
            <IconButton
              label="Branch from here"
              tooltip="New chat from this reply, on any agent"
              icon="branch"
              size="xs"
              iconSize={12}
              onClick={onBranch}
            />
          ) : null}
          {onRegenerate ? (
            <IconButton
              label="Regenerate"
              tooltip="Send your last message again for a new answer"
              icon="reload"
              size="xs"
              iconSize={12}
              onClick={onRegenerate}
            />
          ) : null}
          {actions}
          {workedFor ? <span className="chat-reply-time">{workedFor}</span> : null}
        </div>
      ) : null}
    </article>
  );
});
