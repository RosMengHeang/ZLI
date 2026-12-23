import { videoUrl } from "@zli-v2/contracts";
import { useState } from "react";

import { Button } from "../ui/Button.js";
import { EmptyState } from "../ui/Pane.js";
import { baseName } from "./filePaths.js";
import { formatFileSize } from "./ImagePreview.js";

/** Plays a video file from the worktree, fitted to the panel. */
export function VideoPreview({ worktreeId, path, size }: { worktreeId: string; path: string; size: number }) {
  const [failed, setFailed] = useState(false);
  if (failed) {
    return (
      <EmptyState
        icon="alert"
        tone="danger"
        title="The video could not be played"
        detail={`ZLI plays common MP4 and WebM videos stored on this computer. ${baseName(path)} may use another format or be on another machine.`}
      >
        <Button icon="reload" onClick={() => setFailed(false)}>
          Try again
        </Button>
      </EmptyState>
    );
  }
  return (
    <div className="file-image">
      <div className="file-image-stage">
        {/* biome-ignore lint/a11y/useMediaCaption: a video file from the worktree comes without a caption track. */}
        <video
          src={videoUrl(worktreeId, path)}
          controls
          preload="metadata"
          aria-label={baseName(path)}
          onError={() => setFailed(true)}
        />
      </div>
      <div className="file-image-bar">
        <span className="file-image-meta">{formatFileSize(size)}</span>
      </div>
    </div>
  );
}
