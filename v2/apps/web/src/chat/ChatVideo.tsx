import { videoMimeType, videoUrl } from "@zli-v2/contracts";
import { useState } from "react";

import { baseName } from "../files/filePaths.js";
import { Icon } from "../ui/Icon.js";
import { useChatWorktree } from "./ChatImage.js";

export function isVideoPath(path: string): boolean {
  return videoMimeType(path) !== undefined;
}

/**
 * A video file from the chat's worktree, playing in place. One the reply only `mentioned` goes away when it
 * cannot play, since its name is already in the text. `label` captions it in place of the file name.
 */
export function ChatVideo({
  path,
  label,
  mentioned = false,
}: {
  path: string;
  label?: string | undefined;
  mentioned?: boolean;
}) {
  const worktreeId = useChatWorktree();
  const [failed, setFailed] = useState(false);
  const name = baseName(path.replaceAll("\\", "/"));
  if (!worktreeId || failed) {
    if (mentioned) return null;
    return (
      <span className="chat-image-missing" title={`ZLI cannot play ${path}`}>
        <Icon name="play" size={12} />
        {name}
      </span>
    );
  }
  return (
    <span className="chat-video">
      {/* biome-ignore lint/a11y/useMediaCaption: an agent's video file comes without a caption track. */}
      <video
        src={videoUrl(worktreeId, path)}
        controls
        preload="metadata"
        aria-label={label || name}
        onError={() => setFailed(true)}
      />
      <span className="chat-video-name" title={path}>
        {label || name}
      </span>
    </span>
  );
}
