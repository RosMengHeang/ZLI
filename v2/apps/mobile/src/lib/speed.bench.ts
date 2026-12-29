import { ProjectionStore } from "@zli-v2/client-runtime";
import type { RuntimeProjection } from "@zli-v2/contracts";
import { bench, describe } from "vitest";

import { buddyRows } from "./buddies.js";
import { sampleProjection } from "./fixtures.js";
import { byNeed, machineItems } from "./homeList.js";
import { type ParsedPieces, parseGrowing, parseMarkdown } from "./markdown.js";
import { liveLine, QuietFeed } from "./quietFeed.js";
import { subAgentsOf, withSubAgents } from "./subAgents.js";
import { keepUnchanged, type TranscriptItem, transcript } from "./transcript.js";
import { activityGroups, conversationMessages, pendingRequests, projectSections } from "./views.js";

const CHATS = 200;
const MESSAGES = 60;
const STEPS = 400;

/** A desktop with months of history: many chats, each with its messages, and one open chat with its steps. */
function bigHistory(): RuntimeProjection {
  const base = sampleProjection();
  const thread = base.threads[0];
  const project = base.projects[0];
  const worktree = base.worktrees[0];
  if (!thread || !project || !worktree) throw new Error("the fixture has no chat");
  const id = <T>(value: string) => value as T;
  const projects = Array.from({ length: 8 }, (_, index) => ({
    ...project,
    projectId: id<typeof project.projectId>(`project-${index}`),
    name: `project ${index}`,
  }));
  const worktrees = Array.from({ length: 60 }, (_, index) => ({
    ...worktree,
    worktreeId: id<typeof worktree.worktreeId>(`worktree-${index}`),
    projectId: id<typeof project.projectId>(`project-${index % 8}`),
  }));
  const threads = Array.from({ length: CHATS }, (_, index) => ({
    ...thread,
    threadId: id<typeof thread.threadId>(`thread-${index}`),
    worktreeId: id<typeof worktree.worktreeId>(`worktree-${index % 60}`),
    status: index === 0 ? ("working" as const) : index % 3 === 0 ? ("stopped" as const) : ("idle" as const),
    activeTurnId: id<NonNullable<typeof thread.activeTurnId>>("turn-59"),
  }));
  const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
  const messages = threads.flatMap((entry, chat) =>
    Array.from({ length: MESSAGES }, (_, index) => ({
      messageId: `m-${chat}-${index}`,
      threadId: entry.threadId,
      turnId: `turn-${index - (index % 2) + 1}`,
      role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
      text: `Changed **the form** in \`src/form-${index}.ts\` and ran the tests. `.repeat(6),
      createdAt: at(chat + index),
    })),
  );
  const activities = Array.from({ length: STEPS }, (_, index) => ({
    activityId: `a-${index}`,
    threadId: id<typeof thread.threadId>("thread-0"),
    turnId: `turn-${(index % 30) * 2 + 1}`,
    kind: "command" as const,
    title: "pnpm test",
    status: "completed" as const,
  }));
  return { ...base, projects, worktrees, threads, messages, activities: activities as never, requests: [] };
}

const projection = bigHistory();
const reply = `${"## Part\n\nThe **form** sends once, see `src/form.ts`.\n\n- one\n- two\n\n```ts\nconst a = 1;\n```\n\n".repeat(40)}`;

describe("one streamed word", () => {
  const feed = new QuietFeed();
  feed.read(projection);
  let tick = 0;
  bench("what the Chats list does with it", () => {
    tick += 1;
    const updatedAt = new Date(tick).toISOString();
    const next = {
      ...projection,
      lastSequence: tick,
      messages: [...(projection.messages ?? [])],
      threads: projection.threads.map((thread, index) => (index === 0 ? { ...thread, updatedAt } : thread)),
    };
    if (feed.read(next) !== projection) throw new Error("the list was rebuilt");
    liveLine(next, "thread-0");
  });

  bench("building the Chats list and tab counts once", () => {
    projectSections(projection);
    activityGroups(projection);
    pendingRequests(projection);
    buddyRows(projection);
  });

  bench("the calm Chats list the phone draws", () => {
    byNeed(projection, false);
    machineItems(undefined);
  });

  let last: TranscriptItem[] = [];
  bench("the open chat's rows", () => {
    const thread = projection.threads[0];
    if (!thread) return;
    const messages = conversationMessages(projection, thread);
    const rows = transcript(
      messages.filter((message) => message.threadId === thread.threadId),
      (projection.activities ?? []).filter((step) => step.threadId === thread.threadId && !step.subAgent),
    );
    last = keepUnchanged(last, withSubAgents(rows, subAgentsOf(projection, thread.threadId)));
  });

  bench("a long reply's Markdown, read whole", () => {
    parseMarkdown(`${reply} word`);
  });

  let pieces: ParsedPieces = parseGrowing(reply, new Map()).pieces;
  let words = "";
  bench("a long reply's Markdown, as the chat reads it", () => {
    words = words.length > 400 ? "" : `${words} word`;
    pieces = parseGrowing(`${reply}${words}`, pieces).pieces;
  });
});

describe("folding an event", () => {
  const store = new ProjectionStore();
  store.replaceValidated(projection);
  let sequence = projection.lastSequence;
  bench("a word into the history", () => {
    sequence += 1;
    store.applyValidated({
      sequence,
      occurredAt: "2026-01-02T00:00:00.000Z",
      event: {
        type: "thread.message.appended",
        message: { messageId: "m-0-59", threadId: "thread-0", turnId: "turn-59", role: "assistant", text: "" },
      },
    } as never);
  });
});
