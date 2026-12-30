import { describeQuestions, liveReportItems } from "@zli-v2/client-runtime";
import { type BuddyMessage, managedOf, type ReportItem, type RuntimeProjection } from "@zli-v2/contracts";
import { useState } from "react";

import { customChatTitle } from "../sessions/chatTitles.js";
import { Button } from "../ui/Button.js";
import type { Run } from "./useRun.js";

/** What the person's chats did, one line each: open the chat, or answer its question here. */
export function ReportCard({
  message,
  projection,
  run,
  onOpenChat,
}: {
  message: BuddyMessage;
  projection: RuntimeProjection;
  run: Run;
  onOpenChat(threadId: string): void;
}) {
  const report = message.report;
  if (!report) return null;
  return (
    <div className="buddy-report">
      <ul>
        {liveReportItems(projection, report.items).map((item) => (
          <ReportRow
            key={item.itemId}
            messageId={message.messageId}
            item={item}
            projection={projection}
            run={run}
            onOpenChat={onOpenChat}
          />
        ))}
      </ul>
      {report.more?.length ? <p className="buddy-report-more">and {report.more.length} more</p> : null}
      {report.note ? <p className="buddy-report-more">{report.note}</p> : null}
    </div>
  );
}

function ReportRow({
  messageId,
  item,
  projection,
  run,
  onOpenChat,
}: {
  messageId: string;
  item: ReportItem;
  projection: RuntimeProjection;
  run: Run;
  onOpenChat(threadId: string): void;
}) {
  const [busy, setBusy] = useState(false);
  const thread = projection.threads.find((entry) => entry.threadId === item.threadId);
  const title = (thread && customChatTitle(thread.sessionId ?? thread.threadId)) || item.title;
  const open = () => onOpenChat(item.threadId);
  const request = item.settled
    ? undefined
    : projection.requests?.find((entry) => entry.requestId === item.requestId && entry.kind === "user-input");
  const question = request ? describeQuestions(request.payload)[0] : undefined;
  const answer = async (choice: string) => {
    if (!request || !question) return;
    setBusy(true);
    await run({
      type: "thread.user-input",
      threadId: request.threadId,
      requestId: request.requestId,
      answers: { [question.id]: choice },
    });
    setBusy(false);
  };
  const pass = async (send: boolean) => {
    setBusy(true);
    await run({ type: "buddy.report.pass", messageId, itemId: item.itemId, send });
    setBusy(false);
  };
  return (
    <li className="buddy-report-row">
      <div className="buddy-report-line">
        <p>
          {thread ? (
            <button type="button" className="buddy-report-chat" onClick={open}>
              {title}
            </button>
          ) : (
            <strong>{title}</strong>
          )}{" "}
          {item.text}
        </p>
        {thread ? (
          <Button size="sm" onClick={open}>
            Open
          </Button>
        ) : null}
      </div>
      {item.settled ? <p className="buddy-report-settled">{item.settled}</p> : null}
      {question && item.choices ? (
        <fieldset className="buddy-report-choices" disabled={busy}>
          <legend className="sr-only">Answer {title}</legend>
          {item.choices.map((choice) => (
            <Button key={choice} size="sm" onClick={() => void answer(choice)}>
              {choice}
            </Button>
          ))}
        </fieldset>
      ) : null}
      {item.given && thread && managedOf(projection, thread) ? (
        <div className="buddy-report-choices">
          <Button
            size="sm"
            disabled={busy}
            onClick={() => void run({ type: "buddies.manage.remove", threadId: thread.threadId })}
          >
            Take back
          </Button>
        </div>
      ) : null}
      {item.pass && !item.settled ? (
        // All of it: the end of a long message may be the part that needs the yes.
        <pre className="buddy-report-message">{item.pass.text}</pre>
      ) : null}
      {item.pass && !item.settled ? (
        <fieldset className="buddy-report-choices" disabled={busy}>
          <legend className="sr-only">
            {item.pass.to === item.threadId ? `Send this to ${title}` : `Pass on what ${title} found`}
          </legend>
          <Button size="sm" onClick={() => void pass(true)}>
            Send it
          </Button>
          <Button size="sm" onClick={() => void pass(false)}>
            Don't send
          </Button>
        </fieldset>
      ) : null}
    </li>
  );
}
