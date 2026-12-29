import { SUMMARY_REQUEST } from "@zli-v2/client-runtime";
import {
  MAX_MESSAGES_PER_THREAD,
  type PhoneRunGroup,
  RuntimeProjection,
  type ThreadMessageProjection,
} from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { compactChat, compactView } from "./compact.js";
import { demoMachine, demoProjection } from "./demoDesktop.js";
import { editPlan, parseRanges, replacedKeys, storeRanges } from "./editMessage.js";
import { ids, sampleProjection } from "./fixtures.js";
import { accountForModel } from "./models.js";
import { addOlder, keepLeaving, nextOlder, readOlder } from "./olderHistory.js";
import { approveNote, planToApprove } from "./planApproval.js";
import { quotePassages } from "./quotePassages.js";
import { recentChats, searchChats, searchMachines } from "./searchChats.js";
import { transcript } from "./transcript.js";
import { conversationMessages, isSwitchLine } from "./views.js";

type Said = Partial<ThreadMessageProjection> & { text: string };
const messages = (...said: Said[]) =>
  said.map((message, index) => ({
    messageId: `m${index}`,
    threadId: ids.working,
    role: index % 2 === 0 ? "user" : "assistant",
    ...message,
  })) as ThreadMessageProjection[];

function chat(thread: Record<string, unknown>, said: ThreadMessageProjection[], more: Record<string, unknown> = {}) {
  const base = sampleProjection();
  const projection = RuntimeProjection.parse({
    ...base,
    requests: [],
    queuedMessages: [],
    threads: base.threads.map((entry) => (entry.threadId === ids.working ? { ...entry, ...thread } : entry)),
    messages: said,
    ...more,
  });
  const found = projection.threads.find((entry) => entry.threadId === ids.working);
  if (!found) throw new Error("no thread");
  return { projection, thread: found };
}

const usage = (contextTokens: number) => ({
  usage: [
    {
      usageId: "u",
      threadId: ids.working,
      turnId: "t",
      provider: "codex",
      usage: { contextTokens, contextWindow: 100_000 },
    },
  ],
});
const options = { movesChats: true, ended: false, openRequests: 0 };

describe("the context meter and compacting", () => {
  it("shows how full the context is, and says so once it runs low", () => {
    const said = messages({ text: "Fix it" }, { text: "Done" });
    const full = chat({ status: "idle" }, said, usage(85_000));
    const view = compactView(full.projection, full.thread, said, options);
    expect(view.context).toMatchObject({ tokens: 85_000, window: 100_000 });
    expect(view.blocked).toBeUndefined();
    expect(view.lowNote).toBe("Context is 85% full.");
    const roomy = chat({ status: "idle" }, said, usage(20_000));
    expect(compactView(roomy.projection, roomy.thread, said, options).lowNote).toBeUndefined();
    const old = chat({ status: "idle" }, said);
    expect(compactView(old.projection, old.thread, said, options).context).toBeUndefined();
  });

  it("says why it cannot compact", () => {
    const said = messages({ text: "Fix it" }, { text: "Done" });
    const blocked = (thread: Record<string, unknown>, list = said, change = {}) => {
      const made = chat(thread, list);
      return compactView(made.projection, made.thread, list, { ...options, ...change }).blocked;
    };
    expect(blocked({ status: "working" })).toMatch(/^Wait/u);
    expect(blocked({ status: "waiting" })).toMatch(/^Answer/u);
    expect(blocked({ status: "idle" }, [])).toBe("Nothing to compact yet.");
    expect(blocked({ status: "idle", capabilities: {} }, said, { movesChats: false })).toMatch(/^Update ZLI/u);
    const done = messages({ text: "Fix it" }, { text: "Done" }, { text: "/compact" });
    expect(blocked({ status: "idle", capabilities: { compaction: "native" } }, done)).toMatch(/just compacted/u);
    expect(blocked({ status: "working", capabilities: { compaction: "native" } }, done)).toBe("Compacting now.");
  });

  it("asks the agent, or takes its summary to a fresh session", async () => {
    const said = messages({ text: "Fix it" }, { text: "Done" });
    const { thread } = chat({ status: "idle", capabilities: {}, accountId: "work" }, said);
    const sent: Record<string, unknown>[] = [];
    const switched: unknown[] = [];
    const link = {
      command: async (command: Record<string, unknown>) => {
        sent.push(command);
        return { accepted: true } as never;
      },
      switchAgent: async (action: unknown) => {
        switched.push(action);
        return {};
      },
    };
    const input = { model: "gpt-5.5", reasoningEffort: "high" };
    expect(await compactChat(link, thread, input, () => "q")).toEqual({ ok: true });
    expect(sent[0]?.text).toBe(SUMMARY_REQUEST);
    expect(switched[0]).toMatchObject({
      action: "set",
      change: { threadId: ids.working, provider: thread.provider, accountId: "work", label: "a fresh session" },
    });
    const native = { ...thread, capabilities: { ...thread.capabilities, compaction: "native" } } as typeof thread;
    await compactChat(link, native, input, () => "q");
    expect(sent[1]?.text).toBe("/compact");
    expect(switched).toHaveLength(1);
  });

  it("leaves out the switch line where a chat went on in a fresh session", () => {
    const base = sampleProjection();
    const next = "9a000000-0000-4000-8000-00000000000a";
    const read = (last: string) => {
      const said = [
        ...messages({ text: "Fix it" }, { text: "Done" }, { text: last }, { text: "Summary" }),
        { messageId: "n", threadId: next, role: "user", text: "Go on" },
      ];
      const old = base.threads.find((entry) => entry.threadId === ids.working);
      const projection = RuntimeProjection.parse({
        ...base,
        threads: [...base.threads, { ...old, threadId: next, continues: ids.working, status: "idle" }],
        messages: said,
      });
      const thread = projection.threads.find((entry) => entry.threadId === next);
      if (!thread) throw new Error("no thread");
      return conversationMessages(projection, thread).some(isSwitchLine);
    };
    expect(read(SUMMARY_REQUEST)).toBe(false);
    expect(read("And the tests")).toBe(true);
  });
});

describe("editing a sent message", () => {
  const items = transcript(messages({ text: "One" }, { text: "A" }, { text: "Two" }, { text: "B" }), []);

  it("replaces the last message, or an older one and what came after", () => {
    expect(editPlan(items, { messageId: "m2", text: "Two" }).range).toBeUndefined();
    const older = editPlan(items, { messageId: "m0", text: "One" });
    expect(older.range).toEqual({ from: "m0", after: "m2" });
    expect(older.note).toContain("'One'");
    const after = transcript(
      messages({ text: "One" }, { text: "A" }, { text: "Two" }, { text: "B" }, { text: "One, better" }),
      [],
    );
    expect([...replacedKeys(after, [{ from: "m0", after: "m2" }])]).toEqual(["m0", "m1", "m2", "m3"]);
  });

  it("stores what was replaced within what the phone's safe storage takes", () => {
    const many = Array.from({ length: 60 }, (_, index) => ({ from: `${index}`.repeat(18), after: "b".repeat(36) }));
    const raw = storeRanges(many);
    expect(raw.length).toBeLessThanOrEqual(1_900);
    expect(parseRanges(raw).at(-1)).toEqual(many.at(-1));
    expect(parseRanges("nope")).toEqual([]);
  });
});

describe("a plan to approve", () => {
  it("is the last reply of an agent that may only read", () => {
    const items = transcript(messages({ text: "Plan it" }, { text: "1. Read the form" }), []);
    const thread = { threadId: ids.working, permissionMode: "read-only" } as never;
    expect(planToApprove(thread, items, true)).toBe("m1");
    expect(planToApprove(thread, items, false)).toBeUndefined();
    expect(
      planToApprove({ ...(thread as object), permissionMode: "supervised" } as never, items, true),
    ).toBeUndefined();
    expect(planToApprove(thread, items.slice(0, 1), true)).toBeUndefined();
    const can = { provider: "codex", capabilities: { permissionSwitch: "in-session" } } as never;
    expect(approveNote(can)).toContain("Full access");
  });
});

describe("messages from before the ones the desktop sends", () => {
  const page = (from: number, count: number) =>
    Array.from({ length: count }, (_, index) => ({
      messageId: `x${from + index}`,
      threadId: ids.working,
      role: "user" as const,
      text: "",
    })) as ThreadMessageProjection[];

  it("are looked for in the newest thread that is full", () => {
    const kept = (threadId: string) => (threadId === "a" ? 3 : MAX_MESSAGES_PER_THREAD);
    expect(nextOlder(["a", "b"], kept, new Map())).toBe("b");
    expect(nextOlder(["a", "b"], kept, new Map([["b", { messages: [], more: false, lost: false }]]))).toBeUndefined();
    expect(nextOlder(["a"], kept, new Map())).toBeUndefined();
  });

  it("go before the ones shown, once each, and take in those that leave", () => {
    const first = addOlder(undefined, { messages: page(8, 3), more: true, lost: false }, page(10, 5));
    expect(first.messages.map((message) => message.messageId)).toEqual(["x8", "x9"]);
    const second = addOlder(first, { messages: page(6, 3), more: false, lost: true }, page(10, 5));
    expect(second.messages.map((message) => message.messageId)).toEqual(["x6", "x7", "x8", "x9"]);
    expect(second).toMatchObject({ more: false, lost: true });
    const moved = keepLeaving(second, page(10, 5), page(12, 5));
    expect(moved.messages.at(-1)?.messageId).toBe("x11");
    // A message deleted from the middle did not leave because of newer ones.
    expect(keepLeaving(second, page(10, 5), [...page(10, 1), ...page(12, 3)])).toBe(second);
  });

  it("say why they could not be read", async () => {
    const link = { command: async () => ({ accepted: false, error: { code: "no", message: "Not now." } }) as never };
    expect(await readOlder(link, ids.working, "x1")).toEqual({ ok: false, error: "Not now." });
  });
});

describe("searching chats", () => {
  it("finds names first, then words said, and says which message", () => {
    const base = sampleProjection();
    const projection = RuntimeProjection.parse({
      ...base,
      threads: base.threads.map((thread) =>
        thread.threadId === ids.stopped ? { ...thread, name: "Zebra stripes" } : { ...thread, name: "Other" },
      ),
      messages: [
        { messageId: "z", threadId: ids.working, role: "assistant", text: "The `zebra` crossing is **fixed**." },
      ],
    });
    const { chats, messages } = searchChats(projection, "ZEBRA");
    expect(chats.map((hit) => [hit.thread.threadId, hit.match])).toEqual([[ids.stopped, undefined]]);
    expect(messages.map((hit) => hit.thread.threadId)).toEqual([ids.working]);
    // Markdown's marks are left out, and the words stay marked.
    expect(messages[0]?.match).toEqual({
      messageId: "z",
      snippet: "The zebra crossing is fixed.",
      start: 4,
      length: 5,
    });
    const run = { runs: [{ threadId: ids.working }] } as unknown as PhoneRunGroup;
    expect(searchChats(projection, "zebra", [run]).messages).toEqual([]);
    const none = { chats: [], messages: [] };
    expect(searchChats(projection, "z")).toEqual(none);
    expect(searchChats(projection, "nothing like it")).toEqual(none);
  });

  it("shows a match inside a link or a tag without half of its marks", () => {
    const snippet = (text: string) => {
      const match = searchChats(chat({}, messages({ text: "Fix it" }, { text })).projection, "zebra").messages[0]
        ?.match;
      expect(match?.snippet.slice(match.start, match.start + match.length)).toBe("zebra");
      return match?.snippet;
    };
    expect(snippet("![The form](docs/zebra-in.png) and more")).toBe("…form docs/zebra-in.png and more");
    expect(snippet('See <video src="docs/zebra.mp4" title="It" controls></video> here')).toBe("…zebra.mp4 here");
    expect(snippet("Read [the zebra page](docs/a.md) first")).toBe("Read the zebra page first");
  });

  it("looks at the chats of other machines, and offers the newest chats before anything is typed", () => {
    const machines = [demoMachine()];
    expect(searchMachines(machines, "dark").map((machine) => machine.chats.map((entry) => entry.title))).toEqual([
      ["Add the dark theme"],
    ]);
    expect(searchMachines(machines, "zebra")).toEqual([]);
    expect(searchMachines(undefined, "dark")).toEqual([]);
    const times = recentChats(demoProjection()).map((hit) => (hit.at ? Date.parse(hit.at) : 0));
    expect(times.length).toBeGreaterThan(0);
    expect(times).toEqual([...times].sort((left, right) => right - left));
  });
});

describe("picking a model", () => {
  it("keeps the chat's account when a search finds a model of its own agent", () => {
    const own = { provider: "codex", accountId: "work" };
    expect(accountForModel("codex", { provider: "claude-code", accountId: "home" }, own)).toBe("work");
    expect(accountForModel("codex", { provider: "codex", accountId: "home" }, own)).toBe("home");
    // Before the accounts are read, the open agent has none to give.
    expect(accountForModel("codex", { provider: "codex", accountId: undefined }, own)).toBe("work");
    expect(accountForModel("droid", { provider: "codex", accountId: "work" }, own)).toBeUndefined();
  });
});

describe("the parts of a message to quote", () => {
  it("are its paragraphs and list items, with code kept whole", () => {
    const text = "One.\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\nTwo.\n1. x\n   - more\n2. y\n\n```\n- a\n- b\n```";
    expect(quotePassages(text)).toEqual([
      "One.",
      "```ts\nconst a = 1;\n\nconst b = 2;\n```",
      "Two.",
      "1. x\n   - more",
      "2. y",
      "```\n- a\n- b\n```",
    ]);
    expect(quotePassages("  ")).toEqual([]);
  });
});
