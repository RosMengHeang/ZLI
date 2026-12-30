import { useId, useState } from "react";

import { Collapse } from "../ui/Collapse.js";
import { formatTokens } from "../usage/usage.js";
import { type CompactionCheckpoint, checkpointMarkdown } from "./checkpoint.js";
import type { CompactedTokens, Compaction } from "./compaction.js";
import { Markdown } from "./Markdown.js";

export type CompactionState = "compacting" | "done" | "stopped";

/**
 * The quiet line where a chat was compacted: "Compacted 240k → 18k tokens". Under it opens the summary the
 * agent wrote, and what ZLI kept word for word from before: the person's requests and instructions, what they
 * pointed at, and the files and checks its record shows. The messages above the line stay as they were.
 */
export function CompactionDivider({
  compaction,
  state,
  tokens,
  kept,
}: {
  compaction: Compaction;
  state: CompactionState;
  tokens: CompactedTokens | undefined;
  kept?: CompactionCheckpoint | undefined;
}) {
  const [open, setOpen] = useState(false);
  const summaryId = useId();
  // A native compaction that ended but compacted nothing, or said it failed, says so in the agent's words.
  const outcome = state === "done" ? compaction.outcome : undefined;
  const detail = outcome === "failed" ? compaction.detail?.replace(/\s+/gu, " ").trim() : undefined;
  const text =
    state === "compacting"
      ? "Compacting…"
      : state === "stopped"
        ? "Compacting stopped"
        : outcome === "skipped"
          ? "Nothing to compact"
          : outcome === "failed"
            ? `Compacting failed${detail ? ` · ${clip(detail)}` : ""}`
            : tokens
              ? `Compacted ${formatTokens(tokens.before)} → ${tokens.estimated ? "~" : ""}${formatTokens(tokens.after)} tokens`
              : "Compacted";
  const summary = state === "done" ? compaction.summary?.trim() : undefined;
  // Kept once the compaction went through; a skipped or failed one left the conversation as it was.
  const keptText = state === "done" && !outcome && kept ? checkpointMarkdown(kept) : "";
  const hasBody = !!summary || !!keptText;
  const toggleLabel = summary
    ? open
      ? "Hide summary"
      : "Show summary"
    : open
      ? "Hide what was kept"
      : "Show what was kept";
  return (
    <div className="chat-compaction" role="note">
      <div className="chat-switch">
        <span className="chat-switch-line" aria-hidden="true" />
        <span
          className={`chat-switch-text${state === "compacting" ? " is-live" : ""}`}
          title={detail && detail.length > DETAIL_MAX ? detail : undefined}
        >
          {text}
        </span>
        {hasBody ? (
          <button
            type="button"
            className="chat-compaction-toggle"
            aria-expanded={open}
            aria-controls={summaryId}
            onClick={() => setOpen((value) => !value)}
          >
            {toggleLabel}
          </button>
        ) : null}
        <span className="chat-switch-line" aria-hidden="true" />
      </div>
      {hasBody ? (
        <Collapse open={open}>
          <div id={summaryId} className="chat-compaction-summary">
            {summary ? <Markdown text={summary} /> : null}
            {keptText ? (
              <section className="chat-compaction-kept" aria-label="Kept by ZLI">
                <p className="chat-compaction-kept-head">
                  Kept by ZLI from the messages above, word for word. The next session reads this with{" "}
                  {summary ? "the summary" : "your next message"}.
                </p>
                <Markdown text={keptText} />
              </section>
            ) : null}
          </div>
        </Collapse>
      ) : null}
    </div>
  );
}

const DETAIL_MAX = 120;

function clip(text: string): string {
  return text.length > DETAIL_MAX ? `${text.slice(0, DETAIL_MAX - 1)}…` : text;
}
