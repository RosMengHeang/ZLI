import { thoughtLabel } from "@zli-v2/client-runtime";
import type { ThreadActivityProjection } from "@zli-v2/contracts";
import { useLayoutEffect, useRef } from "react";

import { Collapse } from "../ui/Collapse.js";
import { Icon } from "../ui/Icon.js";
import { Markdown } from "./Markdown.js";

type Activity = ThreadActivityProjection;

export { durationLabel, elapsedLabel, stepDuration, thoughtLabel } from "@zli-v2/client-runtime";
// The line of thinking now lives with the rest of the live status, which the sidebar reads without this file.
export { latestThoughtLine } from "./liveStatus.js";

/**
 * The agent's thinking. While it streams it stays open and follows the newest words; once done it
 * folds to how long it took and opens on request. A block with no text is only its label.
 */
export function ThoughtStep({ entry, open, onToggle }: { entry: Activity; open: boolean; onToggle(): void }) {
  const running = entry.status === "running";
  const text = entry.text?.trim() ?? "";
  const shown = text.length > 0 && (running || open);
  const bodyRef = useRef<HTMLDivElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: each new part of the text moves the view to its end.
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (running && body) body.scrollTop = body.scrollHeight;
  }, [running, text]);
  const label = (
    <>
      {text ? <Icon name="chevronRight" size={11} className="thought-chevron" /> : null}
      <span className={`thought-label${running ? " shimmer-text" : ""}`}>
        {running ? "Thinking…" : thoughtLabel(entry)}
      </span>
    </>
  );
  return (
    <li className={`step is-reasoning is-${entry.status}${shown ? " is-open" : ""}`}>
      {running || !text ? (
        // Not a live region: the working line under the chat already says once that the agent works.
        <div className="step-row thought-row is-static">{label}</div>
      ) : (
        <button className="step-row thought-row" type="button" aria-expanded={open} onClick={onToggle}>
          {label}
        </button>
      )}
      <Collapse open={shown}>
        <div className="thought-body" ref={bodyRef}>
          <Markdown text={text} />
          {entry.truncated ? (
            <p className="thought-cut" title="The rest of this thinking was too long to keep">
              …
            </p>
          ) : null}
        </div>
      </Collapse>
    </li>
  );
}
