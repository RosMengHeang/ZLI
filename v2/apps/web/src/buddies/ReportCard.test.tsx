// @vitest-environment jsdom

import type { BuddyMessage, BuddyProjection, ReportItem, RuntimeProjection } from "@zli-v2/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { RuntimeProvider } from "../runtime/RuntimeProvider.js";
import { BuddyChat } from "./BuddyChat.js";
import { ReportCard } from "./ReportCard.js";
import { buttonNamed } from "./testDom.js";
import { WatchSettings } from "./WatchSettings.js";

const at = "2026-12-28T09:00:00.000Z";
const pip = {
  buddyId: "p",
  name: "Pip",
  color: "jade",
  role: "primary",
  order: 0,
  engine: { mode: "auto" },
  permissionMode: "full-access",
  handoffs: [],
  memory: [],
  pendingMemory: [],
  createdAt: at,
  updatedAt: at,
} as unknown as BuddyProjection;

const item = (extra: Partial<ReportItem> = {}): ReportItem => ({
  itemId: "i1",
  threadId: "t1",
  title: "Login fix",
  kind: "finished",
  text: "finished. Tests pass.",
  ...extra,
});
const question = item({
  kind: "question",
  text: "asks: Keep old results?",
  requestId: "r1",
  choices: ["Keep", "Drop"],
});
const message = (items: ReportItem[], more?: string[]): BuddyMessage => ({
  messageId: "m1",
  buddyId: "p",
  role: "buddy",
  text: "- **Login fix** finished. Tests pass.",
  at,
  report: { items, ...(more ? { more } : {}) },
});
const state = (extra: object = {}) =>
  ({
    projects: [{ projectId: "p1", path: "/work/web", name: "web" }],
    worktrees: [{ worktreeId: "w1", projectId: "p1", path: "/work/web", branch: "main" }],
    threads: [{ threadId: "t1", worktreeId: "w1", provider: "codex", status: "idle", name: "Login fix" }],
    requests: [
      {
        requestId: "r1",
        threadId: "t1",
        kind: "user-input",
        payload: { questions: [{ id: "q1", question: "Keep old results?", options: [{ label: "Keep" }] }] },
      },
    ],
    terminals: [],
    browserTabs: [],
    attention: [],
    lastSequence: 1,
    buddies: [pip],
    buddyMessages: [],
    ...extra,
  }) as unknown as RuntimeProjection;
const watch = (value: object) => ({ buddySettings: { paused: false, quality: "balanced", watch: value } });

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
});
async function show(node: ReactNode) {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(<RuntimeProvider bridge={undefined}>{node}</RuntimeProvider>));
  return container;
}
const labels = (scope: ParentNode) => [...scope.querySelectorAll("button")].map((button) => button.textContent);
const click = (name: string) => act(async () => buttonNamed(name).click());

describe("ReportCard", () => {
  const card = (items: ReportItem[], projection = state(), more?: string[]) => {
    const run = vi.fn(async (_command: Record<string, unknown>) => true);
    const open = vi.fn();
    const shown = show(
      <ReportCard message={message(items, more)} projection={projection} run={run} onOpenChat={open} />,
    );
    return { run, open, shown };
  };

  it("opens the chat from its name and from the button", async () => {
    const { open, shown } = card([item()], state(), ["x", "y"]);
    const container = await shown;
    expect(container.textContent).toContain("Login fix finished. Tests pass.");
    expect(container.textContent).toContain("and 2 more");
    await click("Login fix");
    await click("Open");
    expect(open.mock.calls).toEqual([["t1"], ["t1"]]);
  });

  it("shows a note about the watch under the lines", async () => {
    const report = { items: [item()], note: "I'll only list the rest until tomorrow." };
    const container = await show(
      <ReportCard
        message={{ ...message([item()]), report }}
        projection={state()}
        run={vi.fn(async () => true)}
        onOpenChat={vi.fn()}
      />,
    );
    expect(container.textContent).toContain(report.note);
  });

  it("answers a question with one click, and only while it waits", async () => {
    const { run, shown } = card([question]);
    await shown;
    await click("Keep");
    expect(run).toHaveBeenCalledWith({
      type: "thread.user-input",
      threadId: "t1",
      requestId: "r1",
      answers: { q1: "Keep" },
    });
  });

  it("shows how a settled question ended, without its choices", async () => {
    const container = await card([{ ...question, settled: "You answered" }], state({ requests: [] })).shown;
    expect(container.textContent).toContain("You answered");
    expect(labels(container)).toEqual(["Login fix", "Open"]);
  });

  it("sends a message to another project only on a click, and offers it once", async () => {
    const waiting = item({ kind: "follow", pass: { to: "t2", text: "The endpoint is /v2/users." } });
    const { run, shown } = card([waiting]);
    expect((await shown).textContent).toContain("The endpoint is /v2/users.");
    await click("Send it");
    await click("Don't send");
    const pass = { type: "buddy.report.pass", messageId: "m1", itemId: "i1" };
    expect(run.mock.calls).toEqual([[{ ...pass, send: true }], [{ ...pass, send: false }]]);
    act(() => root?.unmount());
    const container = await card([{ ...waiting, settled: "You sent it" }]).shown;
    expect(labels(container)).toEqual(["Login fix", "Open"]);
  });

  it("only opens a chat that waits for an approval", async () => {
    const container = await card([item({ kind: "approval", text: "waits for your approval.", requestId: "r2" })]).shown;
    expect(labels(container)).toEqual(["Login fix", "Open"]);
  });

  it("still tells about a chat that was deleted since", async () => {
    const container = await card([item()], state({ threads: [] })).shown;
    expect(container.textContent).toContain("Login fix finished.");
    expect(labels(container)).toEqual([]);
  });
});

describe("the offer to watch", () => {
  const chat = async (extra: object = {}) => {
    const run = vi.fn(async (_command: Record<string, unknown>) => true);
    const container = await show(
      <BuddyChat
        buddy={(extra as { buddy?: BuddyProjection }).buddy ?? pip}
        projection={state(extra)}
        run={run}
        onOpenThread={() => undefined}
        renderReply={() => null}
      />,
    );
    return { run, container };
  };
  const OFFER = "Want me to keep an eye on your chats?";
  const sent = (run: { mock: { calls: Array<[Record<string, unknown>]> } }) =>
    run.mock.calls.map(([command]) => command);

  it("is made once, by the Primary, and turns watching on when accepted", async () => {
    const { run, container } = await chat();
    expect(container.textContent).toContain(OFFER);
    await click("Yes, watch them");
    expect(sent(run)).toEqual(
      expect.arrayContaining([{ type: "buddies.watch.set", on: true }, { type: "buddies.watch.offered" }]),
    );
  });

  it("is dropped by Not now", async () => {
    const { run } = await chat();
    await click("Not now");
    expect(sent(run)).toEqual([{ type: "buddies.watch.offered" }]);
  });

  it("does not come back, and no other buddy makes it", async () => {
    expect((await chat(watch({ on: false, muted: [], offered: true }))).container.textContent).not.toContain(OFFER);
    expect((await chat({ buddy: { ...pip, role: "buddy" } })).container.textContent).not.toContain(OFFER);
  });

  it("shows a report as a card in the chat", async () => {
    const { container } = await chat({ buddyMessages: [message([item()])] });
    expect(labels(container)).toContain("Open");
    expect(container.querySelector(".buddy-chat-say")?.textContent ?? "").not.toContain("Tests pass");
  });
});

describe("WatchSettings", () => {
  it("switches watching, and lists what is muted and followed", async () => {
    const run = vi.fn(async (_command: Record<string, unknown>) => true);
    const follow = { followId: "f1", watch: "t1", note: "", at };
    const container = await show(
      <WatchSettings
        projection={state({ ...watch({ on: true, since: at, muted: ["t1"] }), follows: [follow] })}
        run={run}
      />,
    );
    expect(container.textContent).toContain("When Login fix is done, tell you");
    await act(async () => container.querySelector<HTMLInputElement>('input[role="switch"]')?.click());
    await click("Unmute");
    await click("Remove");
    expect(run.mock.calls.map(([command]) => command)).toEqual([
      { type: "buddies.watch.set", on: false },
      { type: "buddies.watch.mute", threadId: "t1", muted: false },
      { type: "buddies.follow.remove", followId: "f1" },
    ]);
  });
});
