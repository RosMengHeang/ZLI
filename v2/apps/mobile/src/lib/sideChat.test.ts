import { RuntimeProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { addToDraft, readDraft, setDraft } from "./drafts.js";
import { ids, sampleProjection } from "./fixtures.js";
import { askSideChat, endSideChat, type SideQuestion, sideChatBlocked, sideChatOf, startSideChat } from "./sideChat.js";

const side = "9a000000-0000-4000-8000-000000000003";
const question: SideQuestion = {
  text: "Why did it submit twice?",
  permissionMode: "read-only",
  attachments: [],
  steer: false,
};

function thread(projection: RuntimeProjection, id: string) {
  const found = projection.threads.find((entry) => entry.threadId === id);
  if (!found) throw new Error("no such thread");
  return found;
}

/** Records what is sent. `refuse` is a command type the desktop turns down. */
function recorder(projection: RuntimeProjection, refuse?: string) {
  const sent: Record<string, unknown>[] = [];
  let next = 0;
  return {
    sent,
    newId: () => `9b000000-0000-4000-8000-00000000000${next++}`,
    link: {
      getSnapshot: () => ({ projection }) as never,
      command: async (command: Record<string, unknown>) => {
        sent.push(command);
        return (
          command.type === refuse
            ? { commandId: "c", accepted: false, error: { code: "no", message: "No room." } }
            : { commandId: "c", accepted: true }
        ) as never;
      },
    },
  };
}

function withSide(): RuntimeProjection {
  const base = sampleProjection();
  return RuntimeProjection.parse({
    ...base,
    threads: [
      ...base.threads,
      {
        threadId: side,
        sessionId: "9c000000-0000-4000-8000-000000000001",
        worktreeId: ids.feature,
        provider: "codex",
        status: "idle",
        forkOf: ids.working,
        capabilities: {},
      },
    ],
    messages: [
      { messageId: "a", threadId: ids.working, role: "user", text: "Fix it", createdAt: "2026-12-01T08:00:00.000Z" },
      { messageId: "b", threadId: side, role: "user", text: "Why?", createdAt: "2026-12-01T08:05:00.000Z" },
      {
        messageId: "c",
        threadId: ids.working,
        role: "assistant",
        text: "Fixed",
        createdAt: "2026-12-01T08:10:00.000Z",
      },
    ],
  });
}

describe("side chats on the phone", () => {
  it("starts a fork in the same folder, then asks with the conversation and the rules", async () => {
    const projection = withSide();
    const { link, sent, newId } = recorder(projection);
    const main = thread(projection, ids.working);
    expect(await startSideChat(link, { main, name: "Login", question }, newId)).toMatchObject({ ok: true });
    expect(sent[0]).toMatchObject({ type: "thread.start", forkOf: ids.working, permissionMode: "read-only" });
    expect(sent[1]).toMatchObject({ type: "thread.queue", threadId: sent[0]?.threadId, text: question.text });
    expect(sent[1]?.context).toContain("Login");
    expect(sent[1]?.forkContext).toContain("Fix it");
  });

  it("closes the agent it started when the question is refused", async () => {
    const projection = withSide();
    const { link, sent, newId } = recorder(projection, "thread.queue");
    const main = thread(projection, ids.working);
    expect(await startSideChat(link, { main, name: "Login", question }, newId)).toMatchObject({ ok: false });
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sent.map((command) => command.type)).toEqual([
      "thread.start",
      "thread.queue",
      "thread.stop",
      "session.delete",
    ]);
  });

  it("tells a follow-up only what the main chat said since the last question", async () => {
    const projection = withSide();
    const { link, sent, newId } = recorder(projection);
    const open = sideChatOf(projection, ids.working);
    expect(open?.threadId).toBe(side);
    if (!open) return;
    await askSideChat(link, { main: thread(projection, ids.working), side: open, question }, newId);
    expect(sent[0]?.context).toContain("Fixed");
    expect(sent[0]?.context).not.toContain("Fix it");
  });

  it("ends by stopping the agent and deleting its messages", async () => {
    const projection = withSide();
    const { link, sent } = recorder(projection);
    await endSideChat(link, thread(projection, side));
    expect(sent.map((command) => command.type)).toEqual(["thread.stop", "session.delete"]);
  });

  it("needs a conversation to ask about", () => {
    const projection = { ...withSide(), messages: [] };
    expect(sideChatBlocked(projection, thread(projection, ids.working))).toBe(
      "Side questions start after the first message.",
    );
  });

  it("puts an answer after what is already typed", () => {
    setDraft("chat", "Please do this: ");
    addToDraft("chat", "Remove the handler.");
    expect(readDraft("chat")).toBe("Please do this:\n\nRemove the handler.");
    setDraft("chat", "");
    expect(readDraft("chat")).toBe("");
  });
});
