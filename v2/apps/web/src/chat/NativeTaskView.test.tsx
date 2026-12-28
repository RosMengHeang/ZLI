// @vitest-environment jsdom

import {
  CommandId,
  EnvironmentId,
  ProjectId,
  type RuntimeProjection,
  type SubAgentTranscriptResult,
  ThreadId,
  type ThreadProjection,
} from "@zli-v2/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ZliBridge } from "../runtime/bridge.js";
import { RuntimeProvider } from "../runtime/RuntimeProvider.js";
import { ChatView } from "./ChatView.js";
import { resetDeliveriesForTests } from "./delivery.js";
import { resetDraftsForTests } from "./drafts.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const projectId = ProjectId.parse("00000000-0000-4000-8000-000000000010");
const worktreeId = "00000000-0000-4000-8000-000000000011";
const threadId = ThreadId.parse("00000000-0000-4000-8000-000000000401");
const activityId = `${threadId}:toolu_1`;
const time = (second: number) => new Date(Date.UTC(2026, 11, 26, 10, 0, second)).toISOString();

type Transcript = Extract<SubAgentTranscriptResult, { state: "read" }>;
const transcript = (over: Partial<Transcript> = {}): Transcript => ({
  state: "read",
  revision: "1",
  agentId: "agent7",
  cut: false,
  messages: [
    { messageId: "m1", threadId, role: "user", text: "Fix the poller", createdAt: time(0) },
    { messageId: "m2", threadId, turnId: "sub-1", role: "assistant", text: "Reading it now.", createdAt: time(1) },
    { messageId: "m3", threadId, turnId: "sub-1", role: "assistant", text: "All **fixed**.", createdAt: time(9) },
  ],
  activities: [
    {
      activityId: "s1",
      threadId,
      turnId: "sub-1",
      kind: "command",
      title: "Run the tests",
      command: "pnpm test",
      status: "completed",
      textOffset: 15,
      startedAt: time(2),
      completedAt: time(8),
    },
  ],
  ...over,
});

const roots: ReturnType<typeof createRoot>[] = [];
beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] }));
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  document.body.replaceChildren();
  resetDraftsForTests();
  localStorage.clear();
  resetDeliveriesForTests();
  vi.useRealTimers();
});

async function openTask(
  options: {
    thread?: Partial<ThreadProjection>;
    status?: "running" | "completed" | "failed";
    answer?: SubAgentTranscriptResult;
    detail?: string;
    requests?: RuntimeProjection["requests"];
    messages?: RuntimeProjection["messages"];
    helper?: Partial<ThreadProjection>;
    owner?: string;
  } = {},
) {
  let answer: SubAgentTranscriptResult = options.answer ?? transcript();
  let accept: boolean | "silent" = true;
  let held: Promise<void> | undefined;
  const listeners = new Set<(value: RuntimeProjection) => void>();
  const dispatched: Array<Record<string, unknown>> = [];
  const thread = {
    threadId,
    worktreeId,
    provider: "claude-code",
    status: "idle",
    capabilities: { steering: "native" },
    ...options.thread,
  } as ThreadProjection;
  const status = options.status ?? "completed";
  let projection = {
    ...(options.requests ? { requests: options.requests } : {}),
    ...(options.messages ? { messages: options.messages } : {}),
    environment: {
      environmentId: EnvironmentId.parse("00000000-0000-4000-8000-000000000001"),
      label: "Local",
      protocolVersion: 1,
      capabilities: {},
    },
    projects: [{ projectId, path: "C:/repo", name: "repo" }],
    worktrees: [{ worktreeId, projectId, path: "C:/repo", branch: "main", status: "ready" }],
    threads: [thread, ...(options.helper ? [options.helper] : [])],
    terminals: [],
    browserTabs: [],
    attention: [],
    lastSequence: 1,
    providers: [
      { provider: "claude-code", displayName: "Claude Code", status: "found", path: "claude" },
      { provider: "codex", displayName: "Codex", status: "found", path: "codex" },
    ],
    activities: [
      {
        threadId: options.owner ?? threadId,
        activityId,
        kind: "tool",
        title: "Agent: Fix poller",
        subAgent: "Fix poller",
        status,
        input: [{ key: "prompt", value: "Fix the poller" }],
        ...(status === "running" ? {} : { detail: options.detail ?? "## Report\n\n- one", completedAt: time(10) }),
        startedAt: time(0),
      },
    ],
  } as unknown as RuntimeProjection;
  const bridge = {
    runtime: {
      dispatch: async ({ command }: { command: Record<string, unknown> }) => {
        dispatched.push(command);
        const commandId = CommandId.parse("00000000-0000-4000-8000-000000000099");
        if (command.type === "subAgent.transcript") return { commandId, accepted: true, result: answer };
        await held;
        if (accept === "silent") return undefined;
        if (accept) return { commandId, accepted: true };
        return { commandId, accepted: false, error: { code: "internal", message: "No", retryable: false } };
      },
      getProjection: async () => projection,
      onProjection: (listener: (value: RuntimeProjection) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      attachTerminal: async () => ({ accepted: true }),
      onTerminal: () => () => undefined,
    },
  } as unknown as ZliBridge;
  const container = document.createElement("div");
  const subAgentHost = document.createElement("div");
  document.body.append(container, subAgentHost);
  const root = createRoot(container);
  roots.push(root);
  const draw = () =>
    act(async () =>
      root.render(
        <RuntimeProvider bridge={bridge}>
          <ChatView
            projection={projection}
            thread={projection.threads[0] as ThreadProjection}
            worktree={projection.worktrees[0]}
            onOpenDiff={() => undefined}
            onRestart={() => undefined}
            subAgentHost={subAgentHost}
          />
        </RuntimeProvider>,
      ),
    );
  await draw();
  await act(async () => subAgentHost.querySelector<HTMLButtonElement>('[aria-label^="Open Fix poller"]')?.click());
  const page = () => container.querySelector(".native-task") as HTMLElement;
  return {
    page,
    container,
    dispatched,
    queued: () => dispatched.filter((command) => command.type === "thread.queue"),
    open: () =>
      act(async () => subAgentHost.querySelector<HTMLButtonElement>('[aria-label^="Open Fix poller"]')?.click()),
    answers: (value: boolean | "silent") => {
      accept = value;
    },
    hold: () => {
      let release = () => {};
      held = new Promise((resolve) => {
        release = resolve;
      });
      return () => act(async () => release());
    },
    chat: async (over: Partial<RuntimeProjection>) => {
      projection = { ...projection, ...over, lastSequence: projection.lastSequence + 1 };
      await act(async () => {
        for (const listener of listeners) listener(projection);
      });
      await draw();
    },
    press: async (label: string) => {
      const button = [...page().querySelectorAll("button")].find(
        (entry) => entry.getAttribute("aria-label") === label || entry.textContent === label,
      );
      if (!button) throw new Error(`No button ${label}`);
      await act(async () => button.click());
    },
    next: async (value: SubAgentTranscriptResult) => {
      answer = value;
      await act(async () => vi.advanceTimersByTimeAsync(6_000));
    },
    refuse: () => {
      accept = false;
    },
    type: async (text: string, enter = true) => {
      const box = page().querySelector("textarea") as HTMLTextAreaElement;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(box, text);
        box.dispatchEvent(new Event("input", { bubbles: true }));
      });
      if (enter)
        await act(async () => box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    },
  };
}

describe("a native sub-agent's page", () => {
  it("draws the conversation like a chat, with a finished turn's steps folded above the answer", async () => {
    const { page } = await openTask();
    expect(page().querySelector(".chat-message-user")?.textContent).toContain("Fix the poller");
    expect(page().querySelector(".chat-message-assistant strong")?.textContent).toBe("fixed");
    expect(page().querySelector(".turn-fold-row")?.textContent).toContain("Ran 1 command");
    expect(page().textContent).not.toContain("Read only");
  });

  it("follows a running one and shows the step it is on", async () => {
    const running = transcript();
    const { page, next } = await openTask({ status: "running", answer: { state: "none" } });
    expect(page().querySelector(".chat-message-user")?.textContent).toContain("Fix the poller");
    expect(page().querySelector("textarea")).toBeNull();
    await next({
      ...running,
      messages: running.messages.slice(0, 2),
      activities: running.activities.map(({ completedAt: _done, ...step }) => ({
        ...step,
        status: "running" as const,
      })),
    });
    expect(page().textContent).toContain("Reading it now.");
    expect(page().querySelector(".chat-working")?.textContent).toContain("Run the tests");
  });

  it("renders the report as Markdown when there is no transcript", async () => {
    const { page } = await openTask({ answer: { state: "none" } });
    expect(page().querySelector(".chat-message-assistant li")?.textContent).toBe("one");
    expect(page().querySelector("textarea")).toBeNull();
  });

  it("sends a message through the main agent and keeps it on the page until the sub-agent has it", async () => {
    const { page, dispatched, type, next, chat } = await openTask({
      thread: { status: "working" },
      status: "running",
    });
    await type("Check mobile too");
    const queued = dispatched.find((command) => command.type === "thread.queue");
    const toSubAgent = { activityId, name: "Fix poller" };
    expect(queued).toMatchObject({ threadId, text: "For Fix poller: Check mobile too", steer: true, toSubAgent });
    expect(queued?.context).toContain('to: "agent7"');
    expect(page().querySelector("textarea")?.value).toBe("");
    expect(page().querySelector(".native-task-sending")?.textContent).toBe("On its way through the main chat");
    await chat({
      messages: [
        {
          messageId: "relay",
          queueId: String(queued?.queueId),
          threadId,
          role: "user",
          text: "For Fix poller: Check mobile too",
          toSubAgent,
          createdAt: new Date().toISOString(),
        },
      ],
    });
    expect(page().textContent?.split("Check mobile too")).toHaveLength(2);
    const read = transcript();
    await next({
      ...read,
      revision: "2",
      messages: [
        ...read.messages,
        {
          messageId: "m4",
          threadId,
          role: "user",
          text: "Check mobile too",
          createdAt: new Date(Date.now() + 1_000).toISOString(),
        },
      ],
    });
    expect(page().querySelector(".native-task-sending")).toBeNull();
    expect(page().textContent?.split("Check mobile too")).toHaveLength(2);
  });

  it("keeps a message the main agent skipped in its place, and says so", async () => {
    const relay = (id: string, text: string, second: number) => ({
      messageId: id,
      threadId,
      role: "user" as const,
      text: `For Fix poller: ${text}`,
      toSubAgent: { activityId, name: "Fix poller" },
      createdAt: time(second),
    });
    const read = transcript();
    const { page } = await openTask({
      messages: [relay("r1", "Check the mobile layout", 20), relay("r2", "Run the unit tests", 22)],
      answer: transcript({
        messages: [
          ...read.messages,
          { messageId: "m4", threadId, role: "user", text: "Run the unit tests", createdAt: time(23) },
        ],
      }),
    });
    expect([...page().querySelectorAll(".chat-message-user, .native-task-sending")].map((e) => e.textContent)).toEqual([
      expect.stringContaining("Fix the poller"),
      expect.stringContaining("Check the mobile layout"),
      "The main agent has not passed this on",
      expect.stringContaining("Run the unit tests"),
    ]);
  });

  it("sends a message nobody answered again under the same id, and other words under a new one", async () => {
    const { page, queued, type, press, answers } = await openTask();
    answers("silent");
    await type("Again");
    expect(page().querySelector(".composer-error")?.textContent).toContain("will not send it twice");
    await press("Send to Fix poller");
    await type("Other words");
    answers(true);
    await press("Send to Fix poller");
    const ids = queued().map((command) => command.queueId);
    expect(ids).toEqual([ids[0], ids[0], ids[2], ids[2]]);
    expect(ids[2]).not.toBe(ids[0]);
    expect(page().querySelector("textarea")?.value).toBe("");
  });

  it("empties the box when a message nobody answered turns out to have arrived", async () => {
    const { page, queued, type, chat, answers } = await openTask();
    answers("silent");
    await type("Again");
    await chat({
      messages: [
        {
          messageId: "relay",
          queueId: String(queued()[0]?.queueId),
          threadId,
          role: "user",
          text: "For Fix poller: Again",
          toSubAgent: { activityId, name: "Fix poller" },
          createdAt: new Date().toISOString(),
        },
      ],
    });
    expect(page().querySelector("textarea")?.value).toBe("");
    expect(page().querySelector(".composer-error")).toBeNull();
    expect(page().textContent?.split("Again")).toHaveLength(2);
  });

  it("empties a reopened box once the send ends, but keeps words written since", async () => {
    for (const since of [undefined, "Something new"]) {
      const { page, type, press, hold, open } = await openTask({ thread: { status: "waiting" } });
      const release = hold();
      await type("Check mobile");
      await press("Answer in the main chat");
      await open();
      expect(page().querySelector("textarea")?.value).toBe("Check mobile");
      if (since) await type(since, false);
      await release();
      expect(page().querySelector("textarea")?.value).toBe(since ?? "");
    }
  });

  it("answers what the sub-agent of a helper asks on its page", async () => {
    const helper = ThreadId.parse("00000000-0000-4000-8000-000000000402");
    const { page, dispatched } = await openTask({
      status: "running",
      owner: helper,
      helper: {
        threadId: helper,
        worktreeId: worktreeId as ThreadProjection["worktreeId"],
        provider: "claude-code",
        status: "waiting",
        capabilities: {},
        name: "Owl",
        startedBy: threadId,
      },
      requests: [
        {
          requestId: "sub",
          threadId: helper,
          kind: "approval",
          payload: { toolName: "Bash", input: { command: "echo sub" }, subAgent: { activityId, name: "Fix poller" } },
        },
      ] as RuntimeProjection["requests"],
    });
    expect(page().textContent).toContain("echo sub");
    const allow = [...page().querySelectorAll<HTMLButtonElement>(".chat-request-choice")].find((entry) =>
      /allow|approve|yes/iu.test(entry.textContent ?? ""),
    );
    await act(async () => allow?.click());
    expect(dispatched.find((command) => command.type === "thread.respond")).toMatchObject({
      threadId: helper,
      requestId: "sub",
    });
  });

  it("still says a message was not passed on when the page is opened later", async () => {
    const { page, next } = await openTask({
      messages: [
        {
          messageId: "relay",
          threadId,
          role: "user",
          text: "For Fix poller: Check mobile too",
          toSubAgent: { activityId, name: "Fix poller" },
          createdAt: time(20),
        },
      ],
    });
    await next(transcript({ revision: "2" }));
    expect(page().textContent).toContain("Check mobile too");
    expect(page().querySelector(".native-task-sending")?.textContent).toContain("has not passed this on");
  });

  it("stops this sub-agent alone, and says so when that fails", async () => {
    const { page, dispatched, press, refuse } = await openTask({ status: "running" });
    await press("Stop Fix poller");
    expect(dispatched.filter((command) => /stop|interrupt/u.test(String(command.type)))).toEqual([
      { type: "subAgent.stop", threadId, activityId },
    ]);
    refuse();
    await press("Stop Fix poller");
    expect(page().textContent).toContain("could not be stopped");
  });

  it("offers a stopped Claude sub-agent no message box, since Claude never wakes it", async () => {
    const claude = await openTask({
      status: "failed",
      detail: "Stopped",
      messages: [
        {
          messageId: "relay",
          threadId,
          role: "user",
          text: "For Fix poller: Check mobile too",
          toSubAgent: { activityId, name: "Fix poller" },
          createdAt: time(20),
        },
      ],
    });
    expect(claude.page().querySelector(".native-task-sending")?.textContent).toContain("stopped before it got this");
    expect(claude.page().querySelector("textarea")).toBeNull();
    expect(claude.page().textContent).toContain("Continue as ZLI agent");
    const codex = await openTask({ status: "failed", detail: "Stopped", thread: { provider: "codex" } });
    expect(codex.page().querySelector("textarea")).not.toBeNull();
  });

  it("says why it failed", async () => {
    const { page } = await openTask({ status: "failed", detail: 'Agent "Fix poller" failed: The feed is down.' });
    expect(page().querySelector(".native-task-ended")?.textContent).toContain("Fix poller failed.The feed is down.");
  });

  it("does not say why it failed twice when the conversation ends with the reason", async () => {
    const { page } = await openTask({
      status: "failed",
      detail: 'Agent "Fix poller" failed: Ended early: API Error: The feed is down.',
      answer: transcript({
        messages: [
          { messageId: "m1", threadId, role: "assistant", text: "API Error: The feed is down.", createdAt: time(5) },
        ],
        activities: [],
      }),
    });
    expect(page().textContent?.split("The feed is down.")).toHaveLength(2);
    expect(page().querySelector(".native-task-ended")?.textContent).toContain("Fix poller failed.");
  });

  it("times a woken one from the message that woke it", async () => {
    const { page } = await openTask({
      status: "running",
      messages: [
        {
          messageId: "relay",
          threadId,
          role: "user",
          text: "For Fix poller: Check mobile too",
          toSubAgent: { activityId, name: "Fix poller" },
          createdAt: new Date().toISOString(),
        },
      ],
    });
    expect(page().querySelector(".chat-working")?.textContent).toMatch(/^\D*[0-2]s\D*$/u);
  });

  it("answers only this sub-agent's own request", async () => {
    const request = (requestId: string, subAgent: Record<string, string> | undefined, command: string) => ({
      requestId,
      threadId,
      kind: "approval" as const,
      payload: { toolName: "Bash", input: { command }, ...(subAgent ? { subAgent } : {}) },
    });
    const { page, dispatched } = await openTask({
      status: "running",
      thread: { status: "waiting" },
      requests: [
        request("main", undefined, "echo main"),
        request("sub", { activityId, name: "Fix poller" }, "echo sub"),
      ] as RuntimeProjection["requests"],
    });
    expect(page().textContent).toContain("echo sub");
    expect(page().textContent).not.toContain("echo main");
    const allow = [...page().querySelectorAll<HTMLButtonElement>(".chat-request-choice")].find((entry) =>
      /allow|approve|yes/iu.test(entry.textContent ?? ""),
    );
    await act(async () => allow?.click());
    expect(dispatched.find((command) => command.type === "thread.respond")).toMatchObject({ requestId: "sub" });
  });

  it("shows what was written to a Codex sub-agent when Codex leaves it out of the conversation", async () => {
    const { page, chat, next } = await openTask({ thread: { provider: "codex" } });
    await chat({
      messages: [
        {
          messageId: "relay",
          threadId,
          role: "user",
          text: "For Fix poller: And mobile",
          toSubAgent: { activityId, name: "Fix poller" },
          createdAt: time(5),
        },
      ],
    });
    const { messages, activities } = transcript();
    await next(transcript({ revision: "2", messagesHidden: true, messages: messages.slice(1), activities }));
    expect(
      [...page().querySelectorAll(".chat-message-user")].map((entry) => entry.textContent?.replace(/Copy.*$/u, "")),
    ).toEqual([expect.stringContaining("Fix the poller"), expect.stringContaining("And mobile")]);
    expect(page().querySelector(".native-task-sending")).toBeNull();
  });

  it("keeps the text when the message could not be sent", async () => {
    const { page, type, refuse } = await openTask();
    refuse();
    await type("Again");
    expect(page().querySelector("textarea")?.value).toBe("Again");
    expect(page().querySelector(".composer-error")?.textContent).toContain("not sent");
  });

  it("points to the main chat while its agent waits for an answer", async () => {
    const { page } = await openTask({ thread: { status: "waiting" } });
    const answer = [...page().querySelectorAll("button")].find(
      (entry) => entry.textContent === "Answer in the main chat",
    );
    await act(async () => answer?.click());
    expect(document.querySelector(".native-task")).toBeNull();
  });
});
