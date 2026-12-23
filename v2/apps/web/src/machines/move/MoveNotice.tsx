import { canCancelMove, type MachineId, type MoveProgress, moveEnded, type ThreadProjection } from "@zli-v2/contracts";
import { type ReactNode, useState } from "react";

import { formatBytes } from "../../mobile/mobile.js";
import type { MachineBridge } from "../../runtime/bridge.js";
import { Button } from "../../ui/Button.js";
import { Icon } from "../../ui/Icon.js";
import { requestMove, useMoves } from "./moves.js";
import "./move.css";

/**
 * Stands where the message box is while a chat leaves for another machine, and after it has gone. While the agent
 * finishes its turn it sits above the message box, since the person can still write.
 */
export function MoveNotice({
  machine,
  thread,
  title,
  onKeepHere,
  onCopy,
}: {
  machine: MachineBridge | undefined;
  thread: ThreadProjection;
  title: string;
  /** Unlocks a chat whose move another ZLI started, when that one will not finish it. */
  onKeepHere(moveId: string): Promise<unknown>;
  /** Starts a separate chat here from the messages before the move. */
  onCopy?: (() => void) | undefined;
}) {
  const api = machine?.move;
  const moves = useMoves(api);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const gone = thread.move?.state === "departed" ? thread.move : undefined;
  const run = moves.findLast(
    (move) =>
      move.step !== "done" &&
      move.step !== "cancelled" &&
      (move.threadId === thread.threadId || (gone !== undefined && move.returnsTo === thread.threadId)),
  );
  const act = (name: string, action: () => Promise<unknown>) => {
    setBusy(name);
    setError(undefined);
    void action()
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setBusy(undefined));
  };
  const problem = error ? (
    <span className="chat-ended-detail" role="alert">
      {error}
    </span>
  ) : null;

  if (run && api)
    return (
      <Notice
        icon={run.step === "failed" ? "alert" : "monitor"}
        title={run.step === "failed" ? `Could not move to ${run.toLabel}` : `Moving to ${run.toLabel}`}
        detail={stepText(run)}
      >
        {run.step === "sending" && run.totalBytes ? (
          <progress
            className="move-progress"
            aria-label={`Sent to ${run.toLabel}`}
            max={run.totalBytes}
            value={run.sentBytes ?? 0}
          />
        ) : null}
        {problem}
        {moveEnded(run.step) ? (
          <Button size="sm" onClick={() => act("dismiss", () => api.dismiss(run.moveId))}>
            Dismiss
          </Button>
        ) : run.message ? (
          <Button size="sm" loading={busy === "retry"} onClick={() => act("retry", () => api.retry())}>
            Try again
          </Button>
        ) : canCancelMove(run.step) ? (
          <Button size="sm" loading={busy === "cancel"} onClick={() => act("cancel", () => api.cancel(run.moveId))}>
            Cancel move
          </Button>
        ) : null}
      </Notice>
    );

  const { move } = thread;
  if (!move) return null;
  if (!gone)
    return (
      <Notice
        icon="monitor"
        title={`Moving to ${move.machineLabel}`}
        detail="Another ZLI started this move. It takes no messages until the move ends."
      >
        {problem}
        <Button size="sm" loading={busy === "keep"} onClick={() => act("keep", () => onKeepHere(move.moveId))}>
          Keep it here
        </Button>
      </Notice>
    );

  const there = move.machineId as MachineId;
  const here = machine?.current().machineId;
  return (
    <Notice
      icon="monitor"
      title={`This chat is on ${move.machineLabel}`}
      detail="What you see here ends where it left. A copy here would not know what happens there."
    >
      {problem}
      {onCopy ? (
        <Button size="sm" variant="ghost" onClick={onCopy}>
          Start a copy here
        </Button>
      ) : null}
      {api && here ? (
        <>
          <Button
            size="sm"
            loading={busy === "back"}
            disabled={busy !== undefined}
            onClick={() =>
              act("back", async () => {
                const threadId = await api.find(move.moveId, there);
                requestMove({ threadId, from: there, to: here, title, returnsTo: thread.threadId });
              })
            }
          >
            Bring back
          </Button>
          <Button
            size="sm"
            variant="primary"
            loading={busy === "open"}
            disabled={busy !== undefined}
            onClick={() =>
              act("open", async () => {
                const threadId = await api.find(move.moveId, there);
                await api.open({ machineId: there, show: { threadId } });
              })
            }
          >
            Open
          </Button>
        </>
      ) : null}
    </Notice>
  );
}

function Notice({
  icon,
  title,
  detail,
  children,
}: {
  icon: "alert" | "monitor";
  title: string;
  detail: string;
  children: ReactNode;
}) {
  return (
    <div className={`chat-ended move-notice${icon === "alert" ? " is-failed" : ""}`} role="status">
      <Icon name={icon} size={14} />
      <span className="chat-ended-copy">
        <span className="chat-ended-title">{title}</span>
        <span className="chat-ended-detail">{detail}</span>
      </span>
      {children}
    </div>
  );
}

export function stepText(run: MoveProgress): string {
  if (run.message) return run.message;
  switch (run.step) {
    case "waiting":
      return "Waiting for the current turn to end. What you send now goes along.";
    case "packing":
      return "Packing the files and messages.";
    case "sending":
      return `Sent ${formatBytes(run.sentBytes ?? 0)} of ${formatBytes(run.totalBytes ?? 0)}.`;
    case "preparing":
      return `Setting up the folder on ${run.toLabel}.`;
    case "handing-over":
      return `${run.toLabel} is taking over.`;
    default:
      return "";
  }
}
