import { type ThreadActivityTodo, type ThreadQueuedMessage, withoutRoutes } from "@zli-v2/contracts";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";

import { Button, cx, IconButton } from "../ui/Button.js";
import { Icon } from "../ui/Icon.js";
import { DockShape, DockTabs, dockPanelProps } from "../ui/StepDock.js";
import { splitAttachedContext } from "./attachedContext.js";
import { fileName, splitAttachedFiles } from "./attachedFiles.js";

/** The go-ahead for a plan the agent wrote in read-only mode, before it makes any change. */
export type PlanApprovalAction = {
  /** The agent can leave read-only mode in this chat, so approving also lets it edit. */
  canSwitch: boolean;
  /** The chat's agent, when its full access needs more said than any other's. */
  provider?: string | undefined;
  onApprove(): void;
  onChange(): void;
};

export type AgentPlan = {
  todos: readonly ThreadActivityTodo[];
  /** Set while the plan waits for the person's go-ahead. */
  approval?: PlanApprovalAction | undefined;
  onDismiss(): void;
};

export type MessageQueue = {
  messages: readonly ThreadQueuedMessage[];
  canSteer: boolean;
  /** When these messages go out. */
  note: string;
  /** The agent waits on an answer, so nothing can be sent now. */
  waiting: boolean;
  onSteer(queueId: string): void;
  onRemove(queueId: string): void;
};

type Page = "plan" | "queue";

/** The corner piece with the fold button, and the room a second button takes in it. Matches `.work-card-tail`. */
const TAIL = 40;
const TAIL_BUTTON = 26;
/** A longer plan shares these out, so a segment never gets too thin to see. */
const MAX_SEGMENTS = 16;

function approveTooltip(provider: string | undefined): string {
  const moves = "Moves this chat to Full access: it edits files and runs commands without asking";
  return provider === "cursor-agent" ? `${moves}, and without a sandbox` : moves;
}

/**
 * What the agent is doing and what comes after, in one card above the message box: its plan, and the messages waiting
 * their turn. With both they are two tabs; with one, its name has the row to itself. It folds to one line, and by itself once every
 * step is done and nothing waits, giving the message box its room back.
 */
export function WorkCard({
  displayName,
  working,
  plan,
  queue,
}: {
  displayName: string;
  working: boolean;
  plan?: AgentPlan | undefined;
  queue?: MessageQueue | undefined;
}) {
  const id = useId();
  const card = useRef<HTMLElement>(null);
  const refocus = useRef(false);
  const todos = plan?.todos ?? [];
  const waiting = queue && queue.messages.length > 0 ? queue : undefined;
  const done = todos.filter((todo) => todo.status === "completed").length;
  const current = todos.findIndex((todo) => todo.status === "in_progress");
  const finished = todos.length > 0 && done === todos.length;
  const [picked, setPicked] = useState<Page>();
  const [folded, setFolded] = useState<boolean>();
  // A finished plan steps aside: for the queue when there is one, otherwise down to one line. A card the person
  // folded stays folded.
  useEffect(() => {
    if (!finished) return;
    setPicked(undefined);
    setFolded((fold) => fold || undefined);
  }, [finished]);
  const both = todos.length > 0 && waiting !== undefined;
  const page: Page = both ? (picked ?? (finished ? "queue" : "plan")) : waiting ? "queue" : "plan";
  const open = !(folded ?? (finished && !waiting));
  const tabbed = both && open;

  // The button that folds the card is another one once it has folded, so the keyboard follows it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the card folds or opens.
  useLayoutEffect(() => {
    if (refocus.current) card.current?.querySelector<HTMLElement>(".work-card-fold")?.focus({ preventScroll: true });
    refocus.current = false;
  }, [open]);
  const fold = () => {
    refocus.current = true;
    setFolded(open);
  };

  const approval = plan?.approval;
  const actions = approval ? (
    <span className="work-card-actions">
      <Button size="sm" variant="ghost" onClick={approval.onChange}>
        Change plan
      </Button>
      <Button
        size="sm"
        variant="primary"
        tooltip={approval.canSwitch ? approveTooltip(approval.provider) : undefined}
        onClick={approval.onApprove}
      >
        Approve plan
      </Button>
    </span>
  ) : null;
  const dismiss =
    plan && todos.length > 0 && page === "plan" && !working && !approval ? (
      <IconButton label="Hide the plan" tooltip="Hide" icon="x" size="sm" iconSize={13} onClick={plan.onDismiss} />
    ) : null;

  if (todos.length === 0 && !waiting) {
    // With no steps of its own, the plan is the reply above, so the card is only its go-ahead.
    return actions ? (
      <section className="step-dock work-card is-approval" aria-label="The agent's plan">
        <DockShape />
        <div className="work-card-head">
          <span className="work-card-line">
            <Icon name="checks" size={15} />
            <span className="work-card-title">Plan ready</span>
          </span>
          {actions}
        </div>
      </section>
    ) : null;
  }

  const planIcon = finished ? <Icon name="check" size={15} /> : <Icon name="checks" size={15} />;
  const queueIcon = <Icon name="queue" size={15} />;
  const count = waiting?.messages.length ?? 0;
  const counted = `${count} queued ${count === 1 ? "message" : "messages"}`;
  const planState = finished ? "done" : working ? "now" : "todo";
  const tail = open ? TAIL + (dismiss ? TAIL_BUTTON : 0) : 0;

  return (
    <section
      ref={card}
      className={cx("step-dock work-card", working && "is-working", !open && "is-folded")}
      aria-label={both ? "Plan and queue" : waiting ? "Queued messages" : "The agent's plan"}
    >
      <DockShape selected={tabbed && page === "queue" ? 1 : 0} count={tabbed ? 2 : 1} tail={tail} />
      {tabbed ? (
        <DockTabs<Page>
          tail={tail}
          id={id}
          label="Plan and queue"
          selected={page}
          onSelect={setPicked}
          tabs={[
            {
              id: "plan",
              label: (
                <>
                  Plan
                  <span className="step-dock-count">
                    {done} of {todos.length}
                  </span>
                </>
              ),
              name: `Plan, ${done} of ${todos.length} done`,
              icon: planIcon,
              state: planState,
            },
            {
              id: "queue",
              label: (
                <>
                  Up next
                  <span className="step-dock-count">{count}</span>
                </>
              ),
              name: `Up next, ${counted}`,
              icon: queueIcon,
              state: "todo",
            },
          ]}
        />
      ) : (
        <div className="work-card-head">
          <button type="button" className="work-card-line work-card-fold" aria-expanded={open} onClick={fold}>
            {todos.length > 0 ? (
              <>
                <span className={`work-card-icon is-${planState}`}>{planIcon}</span>
                <span className="work-card-title">{finished ? "Plan done" : "Plan"}</span>
                <span className="work-card-note">{open ? "" : todos[current]?.text}</span>
                <Segments done={done} total={todos.length} working={working && current >= 0} />
                <span className="work-card-count">
                  {done} of {todos.length}
                </span>
                {both ? (
                  <span className="work-card-also">
                    {queueIcon}
                    <span className="work-card-count" aria-hidden="true">
                      {count}
                    </span>
                    <span className="sr-only">, {counted}</span>
                  </span>
                ) : null}
              </>
            ) : (
              <>
                <span className="work-card-icon">{queueIcon}</span>
                <span className="work-card-title">Up next</span>
                <span className="work-card-count">
                  {count}
                  <span className="sr-only">{count === 1 ? " queued message" : " queued messages"}</span>
                </span>
                <span className="work-card-note is-end">{waiting?.note}</span>
              </>
            )}
            <Icon name={open ? "chevronDown" : "chevronUp"} size={14} className="work-card-chevron" />
          </button>
          {open ? null : actions}
          {dismiss}
        </div>
      )}
      {tabbed ? (
        <div className="work-card-tail">
          <IconButton
            className="work-card-fold"
            label="Fold the plan and queue"
            tooltip="Fold"
            icon="chevronDown"
            size="sm"
            iconSize={14}
            aria-expanded
            onClick={fold}
          />
          {dismiss}
        </div>
      ) : null}
      {open ? (
        <div className="step-dock-body" {...(tabbed ? dockPanelProps(id, page) : {})}>
          {page === "queue" && waiting ? (
            <QueueList queue={waiting} displayName={displayName} noted={tabbed} />
          ) : (
            <PlanList todos={todos} current={current} />
          )}
          {actions ? (
            <div className="step-dock-foot">
              <span className="work-card-note">Waiting for your go-ahead</span>
              {actions}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

/** One segment for each step: done, in hand, and still to come. */
function Segments({ done, total, working }: { done: number; total: number; working: boolean }) {
  const count = Math.min(total, MAX_SEGMENTS);
  const filled = Math.floor((done / total) * count);
  return (
    <span className={cx("work-card-segments", done === total && "is-done")} aria-hidden="true">
      {Array.from({ length: count }, (_, index) => (
        <span
          // biome-ignore lint/suspicious/noArrayIndexKey: a segment is only its place in the row.
          key={index}
          className={index < filled ? "is-filled" : working && index === filled ? "is-now" : undefined}
        />
      ))}
    </span>
  );
}

function PlanList({ todos, current }: { todos: readonly ThreadActivityTodo[]; current: number }) {
  const panel = useRef<HTMLDivElement>(null);
  // A long plan scrolls inside the card, so the step in hand is brought into view as it moves on.
  useLayoutEffect(() => {
    const area = panel.current;
    const step = area?.querySelectorAll<HTMLElement>(".plan-step")[current];
    if (!area || !step) return;
    const top = step.offsetTop;
    if (top < area.scrollTop || top + step.offsetHeight > area.scrollTop + area.clientHeight)
      area.scrollTop = top - (area.clientHeight - step.offsetHeight) / 2;
  }, [current]);
  return (
    <div ref={panel} className="step-dock-panel work-card-panel">
      <ol className="plan-card-list">
        {todos.map((todo, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: a plan can repeat a step's words, and its order never changes in place.
          <li key={`${index}-${todo.text}`} className={`plan-step is-${todo.status}`}>
            <span className="plan-step-mark" aria-hidden="true">
              {todo.status === "completed" ? <Icon name="check" size={15} /> : null}
            </span>
            <span className="plan-step-text">{todo.text}</span>
            <span className="sr-only">
              {todo.status === "completed" ? ", done" : todo.status === "in_progress" ? ", in progress" : ""}
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}

function QueueList({
  queue,
  displayName,
  noted,
}: {
  queue: MessageQueue;
  displayName: string;
  /** Says under the messages when they go out, where the row above has no room for it. */
  noted: boolean;
}) {
  return (
    <div className="step-dock-panel work-card-panel">
      <ol className="chat-queue-list">
        {queue.messages.map((message, index) => {
          const typed = splitAttachedFiles(message.text);
          const preview = withoutRoutes(splitAttachedContext(typed.text).body.trim().split(/\r?\n/u)[0] ?? "");
          const uploads = message.attachments ?? [];
          const files = [...uploads.map((file) => file.name), ...typed.paths.map(fileName)];
          const onlyImages = typed.paths.length === 0 && uploads.every((file) => file.mimeType !== "text/plain");
          return (
            <li className="chat-queue-item" key={message.queueId}>
              <span className="chat-queue-index" aria-hidden="true">
                {index + 1}
              </span>
              <span className="chat-queue-text" title={withoutRoutes(message.text)}>
                {preview}
              </span>
              {files.length > 0 ? (
                <span className="chat-queue-meta" title={files.join(", ")}>
                  <Icon name={onlyImages ? "image" : "paperclip"} size={11} />
                  {files.length}
                  <span className="sr-only">{files.length === 1 ? " attachment" : " attachments"}</span>
                </span>
              ) : null}
              {queue.canSteer ? (
                <IconButton
                  className="chat-queue-action"
                  label={`Send now: ${preview}`}
                  icon="arrowUp"
                  size="xs"
                  iconSize={13}
                  disabled={queue.waiting}
                  tooltip={
                    queue.waiting
                      ? `Answer ${displayName}'s request first`
                      : `Send now: stops the current turn and sends this to ${displayName}`
                  }
                  onClick={() => queue.onSteer(message.queueId)}
                />
              ) : null}
              <IconButton
                className="chat-queue-action"
                label={`Remove from queue: ${preview}`}
                tooltip="Remove from queue"
                icon="x"
                size="xs"
                iconSize={12}
                onClick={() => queue.onRemove(message.queueId)}
              />
            </li>
          );
        })}
      </ol>
      {noted ? <p className="work-card-caption">{queue.note}</p> : null}
    </div>
  );
}
