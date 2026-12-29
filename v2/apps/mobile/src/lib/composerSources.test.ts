import { RuntimeProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { cachedRead, contextChoices, recipients, sendToRecipients } from "./composerSources.js";
import { ids, sampleProjection } from "./fixtures.js";

const other = "9a000000-0000-4000-8000-000000000009";

function projection(): RuntimeProjection {
  const base = sampleProjection();
  return RuntimeProjection.parse({
    ...base,
    threads: [
      ...base.threads,
      { threadId: other, worktreeId: ids.main, provider: "codex", name: "Docs", status: "idle", capabilities: {} },
    ],
    messages: [
      ...(base.messages ?? []),
      { messageId: "o1", threadId: other, role: "user", text: "Write the docs" },
      { messageId: "o2", threadId: other, role: "assistant", text: "Done." },
    ],
  });
}

const thread = () => {
  const found = projection().threads.find((entry) => entry.threadId === ids.working);
  if (!found) throw new Error("no thread");
  return found;
};

function linkWith(answer: (command: Record<string, unknown>) => unknown) {
  const sent: Record<string, unknown>[] = [];
  return {
    sent,
    link: {
      getSnapshot: () => ({ projection: projection() }) as never,
      subscribe: () => () => {},
      command: async (command: Record<string, unknown>) => {
        sent.push(command);
        const error = answer(command);
        return (error ? { accepted: false, error: { code: "no", message: error } } : { accepted: true }) as never;
      },
    },
  };
}

describe("what # offers", () => {
  it("lists other chats of the project, never this one, and reads what was said", async () => {
    const { link } = linkWith(() => undefined);
    const place = { worktreeId: ids.feature, projectId: ids.project, threadId: ids.working };
    const choices = contextChoices(link, projection(), place, undefined);
    const chats = choices.filter((choice) => choice.kind === "chat");
    expect(chats.some((choice) => choice.key === `chat:${ids.working}`)).toBe(false);
    const docs = chats.find((choice) => choice.key === `chat:${other}`);
    expect(docs?.label).toBe("Docs");
    expect(await docs?.load()).toContain("Agent: Done.");
  });

  it("offers the changes only when a file has some", () => {
    const { link } = linkWith(() => undefined);
    const place = { worktreeId: ids.feature, projectId: ids.project };
    const sources = { files: [{ path: "a.ts" }], branches: undefined, issues: undefined, pullRequests: [] };
    const kinds = (files: { path: string; status?: "modified" }[]) =>
      contextChoices(link, projection(), place, { ...sources, files }).map((choice) => choice.kind);
    expect(kinds([{ path: "a.ts" }])).not.toContain("diff");
    expect(kinds([{ path: "a.ts", status: "modified" }])).toContain("diff");
  });
});

describe("who @ reaches", () => {
  it("lists live agents of the project and not the chat itself", () => {
    const found = recipients(projection(), thread());
    expect(found.some((person) => person.kind === "peer" && person.threadId === ids.working)).toBe(false);
    expect(found).toContainEqual(expect.objectContaining({ kind: "peer", threadId: other, name: "Docs" }));
  });

  it("tells two chats with the same agent apart, and leaves out one that carried on elsewhere", () => {
    const base = projection();
    const docs = base.threads.find((entry) => entry.threadId === other);
    const more = (threadId: string, change: object) => ({ ...docs, name: undefined, threadId, ...change });
    const first = "9a000000-0000-4000-8000-000000000011";
    const second = "9a000000-0000-4000-8000-000000000012";
    const next = "9a000000-0000-4000-8000-000000000013";
    const full = RuntimeProjection.parse({
      ...base,
      threads: [
        ...base.threads,
        more(first, { chatTitle: "Fix the menu" }),
        more(second, { chatTitle: "Fix the footer" }),
        more(next, { chatTitle: "Fix the footer", continues: second }),
      ],
    });
    const peers = recipients(full, thread()).flatMap((person) => (person.kind === "peer" ? [person] : []));
    expect(peers.find((person) => person.threadId === first)?.name).toBe("Fix the menu");
    expect(peers.find((person) => person.threadId === next)?.name).toBe("Fix the footer");
    expect(peers.some((person) => person.threadId === second)).toBe(false);
  });

  it("sends an agent a message and a buddy a job, and says who missed it", async () => {
    const to = [
      { kind: "peer" as const, threadId: other, name: "Docs", detail: "", provider: "codex" },
      { kind: "buddy" as const, buddyId: "b1", name: "Rex", detail: "" },
    ];
    const good = linkWith(() => undefined);
    let next = 0;
    const input = { thread: thread(), projectId: ids.project, to, text: "Look" };
    expect(await sendToRecipients(good.link, input, () => `id-${next++}`)).toEqual({ failed: [] });
    expect(good.sent[0]).toMatchObject({ type: "thread.a2a", targetThreadId: other, text: "Look" });
    expect(good.sent[1]).toMatchObject({
      type: "task.assign",
      task: { buddyId: "b1", kind: "job", goal: "Look", origin: { kind: "chat", threadId: ids.working } },
    });
    const bad = linkWith((command) => (command.type === "task.assign" ? "Rex is paused." : undefined));
    const outcome = await sendToRecipients(bad.link, input, () => "id");
    expect(outcome.failed.map((person) => person.name)).toEqual(["Rex"]);
    expect(outcome.error).toBe("@Rex did not get it. Rex is paused.");
  });
});

describe("lists asked for more than once", () => {
  it("are read once for each desktop, and again after a failure", async () => {
    let reads = 0;
    const read = async () => {
      reads += 1;
      if (reads === 1) throw new Error("offline");
      return reads;
    };
    const desktop = {};
    await expect(cachedRead(desktop, "files", read)).rejects.toThrow("offline");
    expect(await cachedRead(desktop, "files", read)).toBe(2);
    expect(await cachedRead(desktop, "files", read)).toBe(2);
    expect(await cachedRead({}, "files", read)).toBe(3);
  });
});
