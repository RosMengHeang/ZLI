import { BOARD_GROUPS, type BoardRow, boardLine, chatBoard } from "@zli-v2/client-runtime";
import type { BuddyProjection, RuntimeProjection } from "@zli-v2/contracts";
import { useEffect, useMemo, useRef, useState } from "react";

import { customChatTitle } from "../sessions/chatTitles.js";
import { Button } from "../ui/Button.js";
import type { Run } from "./useRun.js";
import "./chatBoard.css";

const REFRESH_MS = 500;
const MINUTE_MS = 60_000;
const SHOWN_DONE = 5;

/** The board, worked out twice a second at most: a chat that streams changes the projection far more often. */
export function useChatBoard(projection: RuntimeProjection): { rows: BoardRow[]; now: number } {
  const [shown, setShown] = useState({ projection, now: Date.now() });
  const latest = useRef(projection);
  const waiting = useRef<ReturnType<typeof setTimeout>>(undefined);
  latest.current = projection;
  useEffect(() => {
    if (projection === shown.projection || waiting.current) return;
    waiting.current = setTimeout(() => {
      waiting.current = undefined;
      setShown({ projection: latest.current, now: Date.now() });
    }, REFRESH_MS);
  }, [projection, shown]);
  useEffect(() => {
    const timer = setInterval(() => setShown({ projection: latest.current, now: Date.now() }), MINUTE_MS / 2);
    return () => {
      clearInterval(timer);
      clearTimeout(waiting.current);
      waiting.current = undefined;
    };
  }, []);
  const rows = useMemo(() => chatBoard(shown.projection, shown.now), [shown]);
  return { rows, now: shown.now };
}

/** The board in one line, under the Primary's name. */
export function BoardLine({ projection }: { projection: RuntimeProjection }) {
  const line = boardLine(useChatBoard(projection).rows);
  return line ? <span className="buddy-primary-line">{line}</span> : null;
}

/** Where every one of the person's chats stands. Each can be opened, given to the Primary and taken back. */
export function ChatBoard({
  primary,
  projection,
  run,
  onOpenChat,
}: {
  primary: BuddyProjection;
  projection: RuntimeProjection;
  run: Run;
  onOpenChat(threadId: string): void;
}) {
  const { rows, now } = useChatBoard(projection);
  const [all, setAll] = useState(false);
  if (rows.length === 0)
    return (
      <p className="buddies-hint">No chats at work. The ones you start show here, with what each one does or needs.</p>
    );
  return (
    <div className="chat-board">
      {BOARD_GROUPS.map(({ group, label }) => {
        const own = rows.filter((row) => row.group === group);
        if (own.length === 0) return null;
        const shown = group === "done" && !all ? own.slice(0, SHOWN_DONE) : own;
        return (
          <section key={group} className="buddies-section" aria-label={label}>
            <h3 className="buddy-label">
              {label} {own.length}
            </h3>
            <ul>
              {shown.map((row) => (
                <ChatRow key={row.chatId} row={row} now={now} primary={primary} run={run} onOpenChat={onOpenChat} />
              ))}
            </ul>
            {own.length > shown.length ? (
              <Button size="sm" variant="ghost" onClick={() => setAll(true)}>
                Show {own.length - shown.length} more
              </Button>
            ) : null}
          </section>
        );
      })}
      {projection.managed?.length ? (
        <div className="chat-board-foot">
          <p className="buddies-hint">Stops the chats {primary.name} has and gives them back to you.</p>
          <Button size="sm" onClick={() => void run({ type: "buddies.manage.stop" })}>
            Stop all
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function ChatRow({
  row,
  now,
  primary,
  run,
  onOpenChat,
}: {
  row: BoardRow;
  now: number;
  primary: BuddyProjection;
  run: Run;
  onOpenChat(threadId: string): void;
}) {
  const [busy, setBusy] = useState(false);
  const minutes = row.group === "working" && row.since ? Math.floor((now - Date.parse(row.since)) / MINUTE_MS) : 0;
  const facts = [
    row.project,
    ...(minutes > 0 ? [`${minutes} min`] : []),
    ...(row.managed ? [`With ${primary.name}`] : []),
  ].filter(Boolean);
  const move = async () => {
    setBusy(true);
    await run({ type: row.managed ? "buddies.manage.remove" : "buddies.manage.set", threadId: row.threadId });
    setBusy(false);
  };
  return (
    <li className={`chat-board-row is-${row.group}`}>
      <button type="button" className="chat-board-open" onClick={() => onOpenChat(row.threadId)}>
        <span className="chat-board-title">{customChatTitle(row.chatId) ?? row.title}</span>
        <span className="chat-board-line">{row.line}</span>
        {facts.length > 0 ? <span className="chat-board-facts">{facts.join(", ")}</span> : null}
      </button>
      <Button size="sm" variant="ghost" disabled={busy} onClick={() => void move()}>
        {row.managed ? "Take back" : `Give to ${primary.name}`}
      </Button>
    </li>
  );
}
