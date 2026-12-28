import type { ThreadActivityProjection } from "@zli-v2/contracts";
import { memo, type ReactNode, useMemo } from "react";

import type { FileLinks } from "../files/FileIndex.js";
import type { TimelineItem } from "../sessions/sessions.js";
import { Collapse } from "../ui/Collapse.js";
import { Icon } from "../ui/Icon.js";
import { trailSummary } from "./turns.js";
import { ChangedFiles, WorkSteps } from "./WorkLog.js";

/* The rows of work between a chat's messages, shared by the main chat and a sub-agent's page. */

export const ChatWork = memo(function ChatWork({
  item,
  showChangedFiles,
  onOpenDiff,
  links,
}: {
  item: Extract<TimelineItem, { kind: "work" }>;
  /** Off once the turn has a checkpoint, which lists the same files with their real diff. */
  showChangedFiles: boolean;
  onOpenDiff(path?: string): void;
  links: FileLinks | undefined;
}) {
  // The plan has its own card above the message box, so its updates are not steps.
  const steps = useMemo(() => item.activities.filter((activity) => !activity.todos), [item.activities]);
  const files = showChangedFiles ? item.changedFiles : [];
  if (steps.length === 0 && files.length === 0) return null;
  return (
    <div className="chat-work">
      {steps.length > 0 ? <WorkSteps activities={steps} onOpenFile={onOpenDiff} links={links} /> : null}
      {files.length > 0 ? <ChangedFiles files={files} onOpenDiff={onOpenDiff} /> : null}
    </div>
  );
});

/** A folded turn opens to its steps and remarks; closed, one line says what the agent did. */
export const TurnFold = memo(function TurnFold({
  foldKey,
  activities,
  time,
  open,
  onToggle,
  indexes,
  renderItem,
}: {
  foldKey: string;
  activities: readonly ThreadActivityProjection[];
  /** "Worked for 1m 05s", when the turn's times are known. */
  time?: string | undefined;
  open: boolean;
  onToggle(key: string): void;
  /** The steps' places in the chat. */
  indexes: readonly number[];
  /** Draws one step. Called only while the fold shows them, so a closed one costs its one line. */
  renderItem(index: number): ReactNode;
}) {
  const summary = useMemo(() => trailSummary(activities), [activities]);
  return (
    <section className={`turn-fold${open ? " is-open" : ""}`} aria-label="Steps of an earlier turn">
      <button type="button" className="turn-fold-row" aria-expanded={open} onClick={() => onToggle(foldKey)}>
        <span className="turn-fold-time">{time ?? "Worked"}</span>
        <span className="turn-fold-summary">{summary}</span>
        <Icon name="chevronRight" size={12} className="turn-fold-chevron" />
      </button>
      <Collapse open={open}>
        <FoldBody indexes={indexes} renderItem={renderItem} />
      </Collapse>
    </section>
  );
}, sameClosedFold);

type FoldProps = { activities: readonly ThreadActivityProjection[]; time?: string | undefined; open: boolean };

/** A closed fold shows one line, so only that line's content redraws it; an open one follows its steps. */
function sameClosedFold(before: FoldProps, after: FoldProps): boolean {
  return !before.open && !after.open && before.activities === after.activities && before.time === after.time;
}

function FoldBody({ indexes, renderItem }: { indexes: readonly number[]; renderItem(index: number): ReactNode }) {
  return <div className="turn-fold-body">{indexes.map((index) => renderItem(index))}</div>;
}
