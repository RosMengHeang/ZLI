import { previewMimeType, ThreadAttachmentData } from "@zli-v2/contracts";
import { createContext, type KeyboardEvent, useContext, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { readFileData, readImageData } from "../files/fileClient.js";
import { baseName } from "../files/filePaths.js";
import { formatFileSize } from "../files/ImagePreview.js";
import { makeCommandId } from "../runtime/commandId.js";
import { useRuntime } from "../runtime/RuntimeProvider.js";
import { IconButton } from "../ui/Button.js";
import { Icon } from "../ui/Icon.js";
import { useOpenModal } from "../ui/openModals.js";

export function isImagePath(path: string): boolean {
  return previewMimeType(path)?.startsWith("image/") ?? false;
}

const ImageWorktree = createContext<string | undefined>(undefined);

/** The worktree that image and video paths in a chat are read from. */
export const ChatImageScope = ImageWorktree.Provider;

export function useChatWorktree(): string | undefined {
  return useContext(ImageWorktree);
}

type ImageState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; url: string; size?: number };

/**
 * A file in the chat's worktree, an image the reply carries inline as a data URL, or a picture the
 * person sent with a message, which the runtime keeps outside the worktree.
 */
export type ImageSource =
  | { path: string }
  | { url: string; name: string }
  | { attachment: string; threadId: string; name: string };

/** A Windows drive path or a POSIX path from the root, as agents print them for files outside the worktree. */
export function isAbsolutePath(path: string): boolean {
  return /^[a-z]:[\\/]/iu.test(path) || path.startsWith("/") || path.startsWith("\\\\");
}

function sourceName(source: ImageSource): string {
  return "name" in source ? source.name : baseName(source.path.replaceAll("\\", "/"));
}

function useImage(source: ImageSource): ImageState {
  const worktreeId = useContext(ImageWorktree);
  const { dispatch } = useRuntime();
  const path = "path" in source ? source.path : undefined;
  const url = "url" in source ? source.url : undefined;
  const attachment = "attachment" in source ? source.attachment : undefined;
  const threadId = "attachment" in source ? source.threadId : undefined;
  const [state, setState] = useState<ImageState>(url ? { status: "ready", url } : { status: "loading" });

  useEffect(() => {
    if (url) {
      setState({ status: "ready", url });
      return;
    }
    if (!attachment && (!path || !worktreeId)) {
      setState({ status: "error", message: "This image is not in the agent's worktree." });
      return;
    }
    let cancelled = false;
    setState({ status: "loading" });
    const read =
      attachment && threadId
        ? readAttachment(dispatch, threadId, attachment)
        : path && isAbsolutePath(path)
          ? readImageData(dispatch, worktreeId ?? "", path)
          : readFileData(dispatch, worktreeId ?? "", path ?? "");
    read.then(
      (data) => {
        if (!cancelled) {
          setState({ status: "ready", url: `data:${data.mimeType};base64,${data.dataBase64}`, size: data.size });
        }
      },
      (cause: unknown) => {
        if (!cancelled) {
          setState({
            status: "error",
            message: cause instanceof Error ? cause.message : "The image could not be read.",
          });
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [dispatch, worktreeId, path, url, attachment, threadId]);

  return state;
}

async function readAttachment(
  dispatch: ReturnType<typeof useRuntime>["dispatch"],
  threadId: string,
  path: string,
): Promise<ThreadAttachmentData> {
  const response = await dispatch({
    protocolVersion: 1,
    commandId: makeCommandId(),
    command: { type: "thread.attachment.read", threadId, path },
  });
  if (!response) throw new Error("The runtime is not connected.");
  if (!response.accepted) throw new Error(response.error.message);
  return ThreadAttachmentData.parse(response.result);
}

/** An image in a reply. Clicking it opens it full size over the app. */
export function ChatImage({ source, alt }: { source: ImageSource; alt?: string | undefined }) {
  const state = useImage(source);
  const [open, setOpen] = useState(false);
  const name = sourceName(source);
  const label = alt?.trim() || name;

  if (state.status === "error") {
    return (
      <span className="chat-image-missing" title={state.message}>
        <Icon name="image" size={12} />
        {name}
      </span>
    );
  }
  return (
    <span className="chat-image-wrap">
      <button
        type="button"
        className={`chat-image${state.status === "loading" ? " is-loading" : ""}`}
        aria-label={`Open ${label}`}
        title={"path" in source ? source.path : name}
        disabled={state.status !== "ready"}
        onClick={() => setOpen(true)}
      >
        {state.status === "ready" ? (
          <img src={state.url} alt={label} draggable={false} />
        ) : (
          <span className="spinner" aria-hidden="true" />
        )}
      </button>
      {open && state.status === "ready" ? (
        <ImageLightbox url={state.url} name={name} size={state.size} onClose={() => setOpen(false)} />
      ) : null}
    </span>
  );
}

/** Loads an image on demand, for rows that only show a name until someone opens them. */
export function ImageViewer({ source, onClose }: { source: ImageSource; onClose(): void }) {
  const state = useImage(source);
  const name = sourceName(source);
  return (
    <ImageLightbox
      url={state.status === "ready" ? state.url : undefined}
      name={name}
      size={state.status === "ready" ? state.size : undefined}
      error={state.status === "error" ? state.message : undefined}
      onClose={onClose}
    />
  );
}

/** The image as large as the window allows, over a dark backdrop. Escape or a click outside closes it. */
function ImageLightbox({
  url,
  name,
  size,
  error,
  onClose,
}: {
  url: string | undefined;
  name: string;
  size?: number | undefined;
  error?: string | undefined;
  onClose(): void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  useOpenModal(ref);
  const [dimensions, setDimensions] = useState<{ width: number; height: number }>();

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    closeRef.current?.focus();
    return () => {
      if (previous?.isConnected) previous.focus();
    };
  }, []);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      onClose();
    }
    if (event.key === "Tab") event.preventDefault();
  };

  const details = [
    dimensions ? `${dimensions.width} × ${dimensions.height}` : undefined,
    size ? formatFileSize(size) : undefined,
  ]
    .filter(Boolean)
    .join(" · ");

  return createPortal(
    <div ref={ref} className="image-lightbox" role="dialog" aria-modal="true" aria-label={name} onKeyDown={onKeyDown}>
      <button className="image-lightbox-scrim" type="button" tabIndex={-1} aria-label="Close image" onClick={onClose} />
      <header className="image-lightbox-bar">
        <span className="image-lightbox-name">{name}</span>
        {details ? <span className="image-lightbox-meta">{details}</span> : null}
        <span className="image-lightbox-spacer" />
        <IconButton ref={closeRef} label="Close" icon="x" size="sm" onClick={onClose} />
      </header>
      <div className="image-lightbox-stage">
        {url ? (
          <img
            src={url}
            alt={name}
            draggable={false}
            onLoad={(event) =>
              setDimensions({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })
            }
          />
        ) : error ? (
          <p className="image-lightbox-error" role="alert">
            {error}
          </p>
        ) : (
          <span className="spinner" aria-hidden="true" />
        )}
      </div>
    </div>,
    document.body,
  );
}
