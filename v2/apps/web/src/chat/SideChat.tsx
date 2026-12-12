import type { ImageMimeType, PermissionMode, RuntimeProjection, ThreadMessageProjection } from "@zli-v2/contracts";
import {
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

import { getBridge } from "../runtime/bridge.js";
import { useRuntimeSelector } from "../runtime/RuntimeProvider.js";
import { entriesForThread, shallowArrayEqual } from "../runtime/runtimeStore.js";
import { handoffTranscript } from "../sessions/handoff.js";
import { Button, IconButton } from "../ui/Button.js";
import { Icon } from "../ui/Icon.js";
import { fileName, type SkippedFile, skippedFilesMessage, withAttachedFiles } from "./attachedFiles.js";
import { AssistantMessage, UserMessage, WorkingStatus } from "./ChatMessages.js";
import {
  type ComposerAttachment,
  isImageType,
  MAX_ATTACHMENTS,
  MAX_FILES,
  MAX_IMAGE_BYTES,
  RemoveAttachment,
  readBase64,
} from "./Composer.js";
import { type ChatQuote, flashCitedMessage, quoteBlock, quoteLabel } from "./citations.js";
import { withContextBlocks } from "./contextSources.js";
import { readDraft, writeDraft } from "./drafts.js";
import { FileBadge } from "./FileBadge.js";
import { attachmentOnlyMessage } from "./pastedText.js";
import { SelectionToolbar } from "./SelectionToolbar.js";
import "./sideChat.css";

/* ---------- What the side agent reads ---------- */

/**
 * How much of the main chat a side chat reads as text, when its agent cannot fork the main chat's own session.
 * The newest messages are kept when it is longer.
 */
export const SIDE_CONTEXT_CHAR_BUDGET = 150_000;
/** How much of what the main chat said since the last side answer a follow-up carries. */
export const SIDE_UPDATE_CHAR_BUDGET = 12_000;

const READ_ONLY_RULE =
  "Do not edit files, run commands that change anything, or start the work yourself. If a good answer needs more than a quick look, say so.";
/** A side chat given more than read access may act, but only when asked: the main chat owns the work. */
const ACTING_RULE =
  "Change files or run commands only when the person asks for it here. The main chat owns the work, so leave it alone otherwise.";

type NameOf = (message: ThreadMessageProjection) => string;

/** Who the side chat is beside, and who it is, so it can pass a message on to the main chat. */
export type SideRulesInput = {
  permissionMode?: PermissionMode;
  /** The main chat's agent id and name. */
  main?: { id: string; name: string } | undefined;
  /** The side chat's own agent id, which signs what it sends. */
  self?: string | undefined;
};

/**
 * What the side chat is, sent with its first question. It has the main chat's conversation, as its own session
 * or as text, and can pass a message on to the main chat when the person asks it to.
 */
export function sideQuestionRules({ permissionMode = "read-only", main, self }: SideRulesInput = {}): string {
  const name = main ? ` (${main.name})` : "";
  const rules = [
    `You are a side chat beside the main chat${name}. You have its conversation so far, but you are not part of it: nothing you say here is added to it. Answer the person's side questions briefly and directly.`,
    permissionMode === "read-only" ? READ_ONLY_RULE : ACTING_RULE,
  ];
  if (main) {
    const signed = self ? `, as "${self}"` : "";
    const shell = self ? ` --as ${self}` : "";
    rules.push(
      `When the person asks you to pass something on to the main chat, such as "tell it to implement this when it is done", send it with the message_agent tool (agent "${main.id}"${signed}), or with \`zli send ${main.id}${shell} "<message>"\` where you only have a shell. Write it as an instruction the main chat can act on without this side chat. A busy main chat gets it after its current turn. Send nothing unless the person asks.`,
    );
  }
  return rules.join(" ");
}

/**
 * The main chat so far as text, for a side chat whose agent could not fork the main chat's own session. The server
 * drops it when the fork was native, so the conversation is never read twice.
 */
export function sideQuestionTranscript(messages: readonly ThreadMessageProjection[], nameOf: NameOf): string {
  const transcript = handoffTranscript(messages, nameOf, SIDE_CONTEXT_CHAR_BUDGET);
  return transcript.included > 0
    ? `The main chat so far:\n<main-chat>\n${transcript.text}\n</main-chat>`
    : "The main chat has no messages yet.";
}

/**
 * What the main chat said after the message with `afterId`, sent with a follow-up so the side agent keeps up.
 * Undefined when nothing new was said, or when `afterId` is gone (the chat was edited), which sends nothing extra.
 */
export function sideQuestionUpdate(
  messages: readonly ThreadMessageProjection[],
  afterId: string | undefined,
  nameOf: NameOf,
): string | undefined {
  const start = afterId === undefined ? 0 : messages.findIndex((message) => message.messageId === afterId) + 1;
  if (start === 0 && afterId !== undefined) return undefined;
  const fresh = messages.slice(start);
  const transcript = handoffTranscript(fresh, nameOf, SIDE_UPDATE_CHAR_BUDGET);
  if (transcript.included === 0) return undefined;
  return [
    "The main chat moved on since your last answer. Its new messages, oldest first:",
    `<main-chat-update>\n${transcript.text}\n</main-chat-update>`,
    "The next side question:",
  ].join("\n\n");
}

/* ---------- The shortcut ---------- */

/** Previews are only made where the browser can make them. */
function freePreview(url: string): void {
  if (url && typeof URL.revokeObjectURL === "function") URL.revokeObjectURL(url);
}

const requestListeners = new Set<() => void>();

/** Asks the chat in focus to open its side question. The window-wide shortcut calls it. */
export function requestSideQuestion(): void {
  for (const listener of requestListeners) listener();
}

/** Calls `listener` when the side question shortcut is pressed. */
export function onSideQuestionRequest(listener: () => void): () => void {
  requestListeners.add(listener);
  return () => {
    requestListeners.delete(listener);
  };
}

/* ---------- The panel ---------- */

/** The right panel's Side question tab, as the chat in focus sees it. */
export type SideChatPanel = {
  /** Where the side question shows while the tab is open; null while it is not there yet. */
  host: HTMLElement | null;
  /** The tab is in the panel, showing or not. */
  tabOpen: boolean;
  /** Opens the tab and brings it to the front. */
  onShow(): void;
  /** Closes the tab. */
  onHide(): void;
};

/**
 * A side chat: a fork of the main chat that knows its conversation but never writes to it, shown in the right
 * panel and closed with it. An answer can go to the main message box, and the side agent can pass a message on
 * to the main chat when the person asks. It reads like the main chat: the same bubbles, replies, working line,
 * and message box.
 */
export function SideChat({
  inPanel = false,
  threadId,
  draftKey,
  starting,
  error,
  onAsk,
  onClose,
  onSendToChat,
  seedQuote,
  onCiteToMain,
  onJumpToMainMessage,
  blocked,
  controls,
  below,
  requests,
}: {
  /** Shown in the right panel, whose tab already names it and closes it. */
  inPanel?: boolean;
  /** The side chat's thread, once the first question started it. */
  threadId: string | undefined;
  /** Keeps the unsent question when the chat is left, so it is there on coming back. */
  draftKey?: string | undefined;
  starting: boolean;
  error: string | undefined;
  /** Images go along as uploads; other files as their paths, listed in the question. */
  /** Resolves true once the question is sent; the box keeps what was typed and attached until then. */
  onAsk(question: string, attachments: ComposerAttachment[]): Promise<boolean>;
  onClose(): void;
  /** Puts an answer in the main chat's message box, to edit and send there. */
  onSendToChat?: ((text: string) => void) | undefined;
  /** A quote sent here from the main chat; a new nonce adds it as a removable chip and focuses the box. */
  seedQuote?: { quote: ChatQuote; nonce: number } | undefined;
  /** Sends a quote selected inside the side chat to the main chat's composer. */
  onCiteToMain?: ((quote: ChatQuote) => void) | undefined;
  /** Falls back to scrolling the main chat when a quote's source is not in the side chat log. */
  onJumpToMainMessage?: ((messageId: string) => void) | undefined;
  /** Why this chat cannot take a side question yet. Asking stays off while it is set. */
  blocked?: string | undefined;
  /** The model picker, beside the send button as on the main message box. */
  controls?: ReactNode;
  /** The permission picker, under the message box as on the main one. */
  below?: ReactNode;
  /** What the side agent is waiting on the person for, such as an approval, above the message box. */
  requests?: ReactNode;
}) {
  const [draft, setDraft] = useState(() => (draftKey ? readDraft(draftKey) : ""));
  useEffect(() => {
    if (draftKey) writeDraft(draftKey, draft);
  }, [draftKey, draft]);
  const [quotes, setQuotes] = useState<ChatQuote[]>([]);
  const [attached, setAttached] = useState<SideAttachment[]>([]);
  const [attachError, setAttachError] = useState<string>();
  const [sentId, setSentId] = useState<string>();
  const [sending, setSending] = useState(false);
  const sendingNow = useRef(false);
  // Closing the side chat while images are being read must not ask anyway.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const attachedRef = useRef(attached);
  attachedRef.current = attached;
  useEffect(
    () => () => {
      for (const item of attachedRef.current) if (item.kind === "image") freePreview(item.previewUrl);
    },
    [],
  );
  /** The same rules as the main message box: images upload, other files go as paths the agent reads from disk. */
  const addFiles = (files: readonly File[]) => {
    setAttachError(undefined);
    const current = attachedRef.current;
    const known = new Set(current.flatMap((item) => (item.kind === "file" ? [item.path] : [])));
    let images = current.filter((item) => item.kind === "image").length;
    let paths = current.length - images;
    const added: SideAttachment[] = [];
    const skipped: SkippedFile[] = [];
    for (const file of files) {
      const id = `${file.name}-${file.size}-${Math.random().toString(36).slice(2)}`;
      const name = file.name || "a file";
      if (isImageType(file.type) && file.size <= MAX_IMAGE_BYTES) {
        if (images >= MAX_ATTACHMENTS) {
          skipped.push({ name, reason: `only ${MAX_ATTACHMENTS} images per message` });
          continue;
        }
        images += 1;
        const previewUrl = typeof URL.createObjectURL === "function" ? URL.createObjectURL(file) : "";
        added.push({ kind: "image", id, file, mimeType: file.type, previewUrl });
        continue;
      }
      const path = getBridge()?.pathForFile?.(file);
      if (!path) {
        skipped.push({
          name,
          reason: isImageType(file.type)
            ? "larger than 10 MB"
            : "only PNG, JPEG, GIF and WebP images can be attached here",
        });
        continue;
      }
      if (known.has(path)) continue;
      if (paths >= MAX_FILES) {
        skipped.push({ name, reason: `only ${MAX_FILES} files per message` });
        continue;
      }
      known.add(path);
      paths += 1;
      added.push({ kind: "file", id, name: file.name || fileName(path), path, size: file.size });
    }
    const problem = skippedFilesMessage(skipped);
    if (problem) setAttachError(problem);
    if (added.length > 0) setAttached((existing) => [...existing, ...added]);
  };
  const removeAttached = (id: string) => {
    setAttached((current) => {
      const gone = current.find((item) => item.id === id);
      if (gone?.kind === "image") freePreview(gone.previewUrl);
      return current.filter((item) => item.id !== id);
    });
    inputRef.current?.focus();
  };
  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const images = [...event.clipboardData.files].filter((file) => file.type.startsWith("image/"));
    if (images.length === 0) return;
    event.preventDefault();
    addFiles(images);
  };
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  const carriesFiles = (event: DragEvent) => [...event.dataTransfer.types].includes("Files");
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const logRef = useRef<HTMLDivElement>(null);
  const addQuote = useCallback((quote: ChatQuote) => {
    setQuotes((current) => (current.some((item) => item.id === quote.id) ? current : [...current, quote]));
    window.requestAnimationFrame(() => inputRef.current?.focus());
  }, []);
  const seedNonce = seedQuote?.nonce;
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new seed nonce adds the quote.
  useEffect(() => {
    if (!seedQuote) return;
    addQuote(seedQuote.quote);
  }, [seedNonce]);
  const jumpToMessage = useCallback(
    (messageId: string) => {
      if (flashCitedMessage(logRef.current, messageId)) return;
      onJumpToMainMessage?.(messageId);
    },
    [onJumpToMainMessage],
  );
  const said = useRuntimeSelector(
    useCallback(
      (value: RuntimeProjection | undefined) => (threadId ? entriesForThread(value?.messages, threadId) : NO_MESSAGES),
      [threadId],
    ),
    shallowArrayEqual,
  );
  const status = useRuntimeSelector(
    useCallback(
      (value: RuntimeProjection | undefined) =>
        threadId ? value?.threads.find((thread) => thread.threadId === threadId)?.status : undefined,
      [threadId],
    ),
  );
  const failure = useRuntimeSelector(
    useCallback(
      (value: RuntimeProjection | undefined) => {
        const side = threadId ? value?.threads.find((thread) => thread.threadId === threadId) : undefined;
        return side?.status === "failed" ? (side.errorMessage ?? "The side agent stopped.") : undefined;
      },
      [threadId],
    ),
  );
  const thinking = starting || status === "working" || status === "starting";
  const shown = said.filter((message) => message.role === "user" || message.role === "assistant");
  const lastAnswerId = shown.findLast((message) => message.role === "assistant")?.messageId;
  useEffect(() => inputRef.current?.focus(), []);
  useEffect(() => {
    const log = logRef.current;
    if (log) log.scrollTop = log.scrollHeight;
  });
  const hasContent = Boolean(draft.trim()) || quotes.length > 0 || attached.length > 0;
  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    const question = draft.trim();
    if (!hasContent || thinking || blocked || sendingNow.current) return;
    sendingNow.current = true;
    setSending(true);
    try {
      await send(question);
    } finally {
      sendingNow.current = false;
      setSending(false);
    }
  };
  const send = async (question: string) => {
    const sent = attached;
    const images = sent.flatMap((item) => (item.kind === "image" ? [item] : []));
    const paths = sent.flatMap((item) => (item.kind === "file" ? [item.path] : []));
    let uploads: ComposerAttachment[];
    try {
      uploads = await Promise.all(
        images.map(async (image) => ({
          name: image.file.name || "image",
          mimeType: image.mimeType,
          dataBase64: await readBase64(image.file),
        })),
      );
    } catch {
      setAttachError("An image could not be read. Remove it and try again.");
      return;
    }
    const asked = question || (sent.length > 0 ? attachmentOnlyMessage(images.length, 0, paths.length) : "");
    const outgoing = withContextBlocks(
      withAttachedFiles(paths, asked),
      quotes.map((quote) => quoteBlock(quote)),
    );
    if (!mounted.current) return;
    setAttachError(undefined);
    if (!(await onAsk(outgoing, uploads))) return;
    // Anything added while this was sending stays for the next question.
    const sentIds = new Set(sent.map((item) => item.id));
    for (const image of images) freePreview(image.previewUrl);
    setDraft((current) => (current.trim() === question ? "" : current));
    setQuotes((current) => current.filter((quote) => !quotes.includes(quote)));
    setAttached((current) => current.filter((item) => !sentIds.has(item.id)));
  };
  return (
    <aside className="side-chat" aria-label="Side question">
      {/* In the panel, its tab names it and closes it. */}
      {inPanel ? null : (
        <header className="side-chat-head">
          <span className="side-chat-title">Side question</span>
          <IconButton label="Close the side question" tooltip="Close (Esc)" icon="x" size="sm" onClick={onClose} />
        </header>
      )}
      <div className="side-chat-log" ref={logRef}>
        {shown.map((message) => {
          if (message.role === "user")
            return (
              <UserMessage
                key={message.messageId}
                message={message}
                links={undefined}
                onJumpToMessage={jumpToMessage}
              />
            );
          // Half an answer is not worth copying or sending, so the one still being written waits.
          const answer = message.text.trim();
          const finished = Boolean(answer) && !(thinking && message.messageId === lastAnswerId);
          return (
            <AssistantMessage
              key={message.messageId}
              message={message}
              links={undefined}
              reply={finished ? answer : undefined}
              actions={
                onSendToChat ? (
                  <Button
                    variant="ghost"
                    size="xs"
                    className="side-chat-send"
                    onClick={() => {
                      onSendToChat(answer);
                      setSentId(message.messageId);
                    }}
                  >
                    {sentId === message.messageId ? "In the message box" : "Send to chat"}
                  </Button>
                ) : undefined
              }
            />
          );
        })}
        {thinking ? <WorkingStatus label="Thinking" live /> : null}
        {blocked && shown.length === 0 ? <p className="side-chat-blocked">{blocked}</p> : null}
        {error || failure ? (
          <p className="inline-error" role="alert">
            {error ?? failure}
          </p>
        ) : null}
      </div>
      <SelectionToolbar containerRef={logRef} onCite={addQuote} onSideChat={onCiteToMain} sideChatLabel="To chat" />
      {requests ? <div className="side-chat-requests">{requests}</div> : null}
      {/* The main message box's own shell, well, and footer, with attachments, the model, and permissions. */}
      <div className="composer-shell side-chat-composer">
        <div className="composer-well">
          <form
            className={`composer${dragging ? " is-dragging" : ""}`}
            onSubmit={(event) => void submit(event)}
            onDragEnter={(event) => {
              if (!carriesFiles(event)) return;
              dragDepth.current += 1;
              setDragging(true);
            }}
            onDragLeave={(event) => {
              if (!carriesFiles(event)) return;
              dragDepth.current = Math.max(0, dragDepth.current - 1);
              if (dragDepth.current === 0) setDragging(false);
            }}
            onDragOver={(event) => {
              if (carriesFiles(event)) event.preventDefault();
            }}
            onDrop={(event) => {
              dragDepth.current = 0;
              setDragging(false);
              const files = [...event.dataTransfer.files];
              if (files.length === 0) return;
              event.preventDefault();
              addFiles(files);
            }}
          >
            {dragging ? (
              <div className="composer-drop" aria-hidden="true">
                <Icon name="paperclip" size={16} />
                Drop to attach
              </div>
            ) : null}
            {attached.length > 0 ? (
              <ul className="composer-attachments" aria-label="Attachments">
                {attached.map((item) => {
                  if (item.kind === "file")
                    return (
                      <li className="composer-attachment is-card" key={item.id} title={item.path}>
                        <FileBadge path={item.path} />
                        <span className="composer-attachment-label">
                          <span>{item.name}</span>
                        </span>
                        <RemoveAttachment name={item.name} onRemove={() => removeAttached(item.id)} />
                      </li>
                    );
                  const name = item.file.name || "image";
                  return (
                    <li className="composer-attachment is-image" key={item.id} title={name}>
                      <span className="composer-attachment-thumb">
                        {item.previewUrl ? (
                          <img src={item.previewUrl} alt="" draggable={false} />
                        ) : (
                          <Icon name="image" size={16} />
                        )}
                        <span className="sr-only">{name}</span>
                      </span>
                      <RemoveAttachment name={name} onRemove={() => removeAttached(item.id)} />
                    </li>
                  );
                })}
              </ul>
            ) : null}
            {quotes.length > 0 ? (
              <ul className="composer-chips" aria-label="Cited for this side question">
                {quotes.map((quote) => {
                  const label = quoteLabel(quote.text);
                  return (
                    <li className="composer-chip is-quote" key={quote.id} title={quote.text}>
                      <Icon className="composer-chip-icon" name="annotate" size={12} aria-hidden="true" />
                      <span className="composer-chip-label">{label}</span>
                      <IconButton
                        className="composer-chip-remove"
                        label={`Remove ${label}`}
                        icon="x"
                        size="xs"
                        iconSize={10}
                        onClick={() => {
                          setQuotes((current) => current.filter((item) => item.id !== quote.id));
                          inputRef.current?.focus();
                        }}
                      />
                    </li>
                  );
                })}
              </ul>
            ) : null}
            <textarea
              ref={inputRef}
              rows={2}
              value={draft}
              aria-label="Side question"
              placeholder="Ask a side question"
              onChange={(event) => setDraft(event.target.value)}
              onPaste={onPaste}
              onKeyDown={(event) => {
                if (
                  event.key === "Backspace" &&
                  quotes.length > 0 &&
                  event.currentTarget.selectionStart === 0 &&
                  event.currentTarget.selectionEnd === 0 &&
                  !event.nativeEvent.isComposing
                ) {
                  event.preventDefault();
                  setQuotes((current) => current.slice(0, -1));
                  return;
                }
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  onClose();
                } else if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  void submit();
                }
              }}
            />
            <div className="composer-footer">
              <IconButton
                label="Attach files"
                tooltip="Attach files. You can also paste or drop them"
                icon="plus"
                iconSize={16}
                className="composer-add"
                onClick={() => fileInputRef.current?.click()}
              />
              <input
                ref={fileInputRef}
                className="sr-only"
                type="file"
                multiple
                tabIndex={-1}
                aria-hidden="true"
                onChange={(event) => {
                  addFiles([...(event.target.files ?? [])]);
                  event.target.value = "";
                }}
              />
              <span className="composer-spacer" />
              {controls}
              <button
                className="send-button"
                type="submit"
                aria-label="Ask"
                data-tooltip="Ask"
                data-shortcut="Enter"
                aria-keyshortcuts="Enter"
                disabled={!hasContent || thinking || sending || Boolean(blocked)}
              >
                <Icon name="arrowUp" size={15} />
              </button>
            </div>
            {attachError ? (
              <p className="composer-error" role="alert">
                <Icon name="alert" size={12} />
                {attachError}
              </p>
            ) : null}
          </form>
          {below ? <div className="composer-below">{below}</div> : null}
        </div>
      </div>
    </aside>
  );
}

const NO_MESSAGES: readonly ThreadMessageProjection[] = [];

/** An image uploads with the question; any other file goes as its path, which the agent reads from disk. */
type SideAttachment =
  | { kind: "image"; id: string; file: File; mimeType: ImageMimeType; previewUrl: string }
  | { kind: "file"; id: string; name: string; path: string; size: number };
