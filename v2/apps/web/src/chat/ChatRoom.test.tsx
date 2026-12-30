// @vitest-environment jsdom

import {
  type BuddyProjection,
  CommandId,
  EnvironmentId,
  ProjectId,
  type RuntimeProjection,
  ThreadId,
  type ThreadProjection,
} from "@zli-v2/contracts";
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ZliBridge } from "../runtime/bridge.js";
import { RuntimeProvider } from "../runtime/RuntimeProvider.js";
import { DEFAULT_SETTINGS, updateAppSettings } from "../settings/appSettings.js";
import { ChatView, placeCheckpoints } from "./ChatView.js";
import { resetDeliveriesForTests } from "./delivery.js";
import { resetDraftsForTests } from "./drafts.js";
import { resetUnsentForTests } from "./unsent.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const projectId = ProjectId.parse("00000000-0000-4000-8000-000000000010");
const worktreeId = "00000000-0000-4000-8000-000000000011";
const hostId = "00000000-0000-4000-8000-000000000401";
const guestId = "00000000-0000-4000-8000-000000000402";

const host = {
  threadId: hostId,
  worktreeId,
  provider: "claude-code",
  status: "idle",
  capabilities: {},
} as ThreadProjection;
const guest = {
  threadId: guestId,
  worktreeId,
  provider: "codex",
  status: "idle",
  capabilities: {},
  name: "Owl",
  joins: hostId,
  startedBy: hostId,
} as ThreadProjection;
const reviewer: BuddyProjection = {
  buddyId: "b-reviewer",
  name: "Reviewer",
  color: "paper",
  role: "buddy",
  order: 1,
  engine: { mode: "prefer", provider: "codex" },
  instructions: "Look for missing tests.",
  permissionMode: "read-only",
  maxActiveJobs: 2,
  handoffs: [],
  memory: [{ noteId: "n1", text: "Prefers small PRs.", source: "you", at: "2026-11-15T08:00:00.000Z" }],
  pendingMemory: [],
  createdAt: "2026-11-15T08:00:00.000Z",
  updatedAt: "2026-11-15T08:00:00.000Z",
};

function projectionWith(overrides: Partial<RuntimeProjection> = {}): RuntimeProjection {
  return {
    environment: {
      environmentId: EnvironmentId.parse("00000000-0000-4000-8000-000000000001"),
      label: "Local",
      protocolVersion: 1,
      capabilities: {},
    },
    projects: [{ projectId, path: "C:/repo", name: "repo" }],
    worktrees: [
      { worktreeId, projectId, path: "C:/repo", branch: "main", status: "ready" },
    ] as RuntimeProjection["worktrees"],
    threads: [host],
    terminals: [],
    browserTabs: [],
    attention: [],
    lastSequence: 1,
    providers: [
      { provider: "claude-code", displayName: "Claude Code", status: "found", path: "claude" },
      { provider: "codex", displayName: "Codex", status: "found", path: "codex" },
    ],
    ...overrides,
  };
}

const roots = new Set<ReturnType<typeof createRoot>>();

async function render(projection: RuntimeProjection, props: Partial<ComponentProps<typeof ChatView>> = {}) {
  const dispatched: Array<{ command: Record<string, unknown> }> = [];
  const bridge = {
    runtime: {
      dispatch: async (request: { command: Record<string, unknown> }) => {
        dispatched.push(request);
        return { commandId: CommandId.parse("00000000-0000-4000-8000-000000000099"), accepted: true as const };
      },
      getProjection: async () => projection,
      onProjection: () => () => undefined,
      attachTerminal: async () => ({ accepted: true }),
      onTerminal: () => () => undefined,
    },
  } as unknown as ZliBridge;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.add(root);
  const show = (next: RuntimeProjection) =>
    act(async () =>
      root.render(
        <RuntimeProvider bridge={bridge}>
          <ChatView
            projection={next}
            thread={next.threads[0] as ThreadProjection}
            worktree={next.worktrees[0]}
            onOpenDiff={() => undefined}
            onRestart={() => undefined}
            {...props}
          />
        </RuntimeProvider>,
      ),
    );
  await show(projection);
  return { container, dispatched, show };
}

const button = (root: ParentNode, name: string) =>
  [...root.querySelectorAll("button")].find(
    (candidate) => candidate.textContent?.trim() === name || candidate.getAttribute("aria-label") === name,
  );

async function type(container: HTMLElement, text: string) {
  const textarea = container.querySelector<HTMLTextAreaElement>("textarea");
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    setter?.call(textarea, text);
    textarea?.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

afterEach(async () => {
  await act(async () => {
    for (const root of roots) root.unmount();
    roots.clear();
  });
  document.body.replaceChildren();
  updateAppSettings(() => structuredClone(DEFAULT_SETTINGS));
});

describe("ChatView with more than one agent", () => {
  const roomMessages = [
    { messageId: "m1", threadId: hostId, role: "user", text: "Add a login page" },
    { messageId: "m2", threadId: hostId, turnId: "t1", role: "assistant", text: "Added login.ts." },
    { messageId: "m3", threadId: guestId, role: "user", text: "@Owl review it" },
    { messageId: "m4", threadId: guestId, turnId: "t2", role: "assistant", text: "Found 2 bugs in login.ts." },
  ] as RuntimeProjection["messages"];

  it("shows replies in order under each speaker and keeps the bottom bar free of room chips", async () => {
    const { container } = await render(projectionWith({ threads: [host, guest], messages: roomMessages }));
    const text = container.textContent ?? "";
    expect(text.indexOf("Added login.ts.")).toBeLessThan(text.indexOf("Found 2 bugs"));
    const speakers = [...container.querySelectorAll(".room-speaker-name")].map((node) => node.textContent);
    expect(speakers).toEqual(["Claude Code", "Owl"]);
    expect(container.querySelector(".composer-below .room-bar")).toBeNull();
  });

  it("sends a plain message to the chat's agent with what the guest said, and @Owl to the guest", async () => {
    const { container, dispatched } = await render(projectionWith({ threads: [host, guest], messages: roomMessages }));
    await type(container, "Fix what Owl found");
    await act(async () => button(container, "Send")?.click());
    const toHost = dispatched.at(-1)?.command as { threadId: string; context?: string };
    expect(toHost.threadId).toBe(hostId);
    expect(toHost.context).toContain("Since your last reply");
    expect(toHost.context).toContain("## Owl\n\nFound 2 bugs in login.ts.");

    await type(container, "@Owl check again");
    await act(async () => button(container, "Send")?.click());
    const toGuest = dispatched.at(-1)?.command as { threadId: string; text: string };
    expect(toGuest.threadId).toBe(guestId);
    expect(toGuest.text).toBe("@Owl check again");
  });

  it("gives a buddy in the chat its instructions and what it remembers", async () => {
    const joined = { ...guest, name: "Reviewer" } as ThreadProjection;
    const { container, dispatched } = await render(
      projectionWith({ threads: [host, joined], buddies: [reviewer], messages: roomMessages?.slice(0, 2) }),
    );
    await type(container, "@Reviewer what do you think?");
    await act(async () => button(container, "Send")?.click());
    const sent = dispatched.at(-1)?.command as { type: string; threadId: string; context?: string };
    expect(sent.type).toBe("thread.queue");
    expect(sent.threadId).toBe(guestId);
    expect(sent.context).toContain("Look for missing tests.");
    expect(sent.context).toContain("- Prefers small PRs.");
  });

  it("does not offer Ask an agent in the + menu", async () => {
    const { container } = await render(projectionWith(), { onBringIn: vi.fn(async () => ({ threadId: guestId })) });
    await act(async () => button(container, "Add")?.click());
    const ask = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((node) =>
      node.textContent?.includes("Ask an agent"),
    );
    expect(ask).toBeUndefined();
  });

  it("offers one manual continuation with reports only after the last native task settles", async () => {
    const threadId = ThreadId.parse(hostId);
    const turnId = "native-turn";
    for (const pending of [true, false]) {
      const { container, dispatched } = await render(
        projectionWith({
          messages: [{ threadId, messageId: "u", role: "user", text: "Delegate", createdAt: "2026-12-01T11:00:00Z" }],
          turns: [{ threadId, turnId, startedAt: "2026-12-01T11:00:01Z", completedAt: "2026-12-01T11:00:10Z" }],
          activities: [0, 1].map((i) => ({
            threadId,
            turnId,
            activityId: `task${i}`,
            originPromptId: "u",
            subAgent: `Review ${i}`,
            kind: "tool" as const,
            title: "Task",
            status: pending && i ? ("running" as const) : ("completed" as const),
            detail: `Report ${i}`,
            startedAt: "2026-12-01T11:00:02Z",
            completedAt: "2026-12-01T11:00:12Z",
          })),
        }),
      );
      const action = button(container, "Continue with reports");
      expect(Boolean(action)).toBe(!pending);
      await act(async () => action?.click());
      expect(button(container, "Continue with reports")).toBeUndefined();
      const sends = dispatched.filter((d) => d.command.type === "thread.queue");
      expect(sends).toHaveLength(pending ? 0 : 1);
      if (!pending) expect(sends[0]?.command.context).toContain("Report 1");
    }
  });
  it.each([
    ["Review only", "read-only"],
    ["Finish the job", "full-access"],
  ])("continues a failed native task after confirmation: %s", async (choice, permissionMode) => {
    const subAgentHost = document.createElement("div");
    const onOpenAgent = vi.fn();
    const projection = projectionWith({
      activities: [
        {
          threadId: ThreadId.parse(hostId),
          activityId: "failed",
          subAgent: "Review",
          kind: "tool",
          title: "Task",
          status: "failed",
        },
      ],
    });
    const { container, dispatched, show } = await render(projection, { subAgentHost, onOpenAgent });
    await act(async () => button(subAgentHost, "Open Review")?.click());
    await act(async () => button(container, "Continue as ZLI agent")?.click());
    const launches = () =>
      dispatched
        .map((d) => d.command)
        .filter(
          (command) =>
            command.type === "thread.start" || command.type === "thread.queue" || command.type === "thread.send",
        );
    expect(launches()).toHaveLength(0);
    await act(async () => button(container, choice)?.click());
    expect(launches()).toEqual([
      expect.objectContaining({
        type: "thread.start",
        provider: host.provider,
        nativeTaskId: "failed",
        startedBy: hostId,
        permissionMode,
      }),
    ]);
    // The new agent opens once the app lists it, and only then.
    expect(onOpenAgent).not.toHaveBeenCalled();
    const started = ThreadId.parse(launches()[0]?.threadId);
    await show({ ...projection, threads: [...projection.threads, { ...host, threadId: started }] });
    expect(onOpenAgent.mock.calls).toEqual([[started]]);
  });
  it("keeps overlapping agents on the launching prompts and no group on an unrelated third prompt", async () => {
    const subAgentHost = document.createElement("div");
    const threadId = ThreadId.parse(hostId);
    const { container } = await render(
      projectionWith({
        messages: ["First", "Second", "Third"].map((text, i) => ({
          messageId: `u${i}`,
          threadId,
          role: "user" as const,
          text,
          createdAt: `2026-12-01T12:0${i}:00Z`,
        })),
        activities: Array.from({ length: 5 }, (_, i) => ({
          threadId,
          activityId: `task${i}`,
          kind: "tool" as const,
          title: "Task",
          subAgent: `Worker ${i}`,
          status: "running" as const,
          originPromptId: i < 2 ? "u0" : "u1",
          startedAt: "2026-12-01T12:03:00Z",
        })),
      }),
      { subAgentHost },
    );
    const rows = [...container.querySelectorAll(".chat-message-user, .sub-agents-title")];
    expect(rows.map((row) => row.textContent)).toEqual(["First", "2 sub-agents", "Second", "3 sub-agents", "Third"]);
    expect(subAgentHost.querySelector(".sub-agents-title")?.textContent).toBe("5 sub-agents");
  });

  it("keeps older native results in Computer and only the latest work inline", async () => {
    const onSubAgentShown = vi.fn<(shown: { name: string; onClose(): void } | undefined) => void>();
    const subAgentHost = document.createElement("div");
    document.body.append(subAgentHost);
    const threadId = ThreadId.parse(hostId);
    const { container } = await render(
      projectionWith({
        messages: [{ threadId, messageId: "u", role: "user", text: "Next", createdAt: "2026-12-01T12:00:00Z" }],
        activities: [
          {
            threadId,
            activityId: "old",
            kind: "tool",
            title: "Task: Earlier",
            subAgent: "Earlier",
            status: "completed",
            detail: "Earlier report",
            startedAt: "2026-12-01T11:00:00Z",
            completedAt: "2026-12-01T11:01:00Z",
          },
          {
            threadId,
            activityId: "new",
            kind: "tool",
            title: "Task: Current",
            subAgent: "Current",
            status: "running",
            detail: "Read",
            startedAt: "2026-12-01T12:01:00Z",
          },
        ],
      }),
      { subAgentHost, onOpenAgent: vi.fn(), onSubAgentShown },
    );
    expect(container.querySelector(".sub-agents-card")?.textContent).toContain("Current");
    expect(container.querySelector(".sub-agent-detail")?.textContent).toBe("Working");
    expect(subAgentHost.querySelector(".sub-agent-detail")?.textContent).toBe("Read");
    expect(container.textContent).not.toContain("Earlier");
    expect(subAgentHost.querySelector(".sub-agents-toggle")?.textContent).toBe("2 sub-agents");
    expect(subAgentHost.textContent).toContain("Earlier");
    expect(subAgentHost.querySelectorAll(".sub-agent-stop")).toHaveLength(1);
    await act(async () => button(subAgentHost, "Open Current")?.click());
    expect(container.querySelector(".native-task")?.textContent).toContain("Read");
    await act(async () => button(subAgentHost, "Open Earlier")?.click());
    expect(container.querySelector(".native-task")?.textContent).toContain("Earlier report");
    const shown = onSubAgentShown.mock.lastCall?.[0];
    expect(shown?.name).toBe("Earlier");
    await act(async () => shown?.onClose());
    expect(onSubAgentShown).toHaveBeenLastCalledWith(undefined);
    expect(container.querySelector(".native-task")).toBeNull();
    expect(container.querySelector(".sub-agents-card")?.textContent).toContain("Current");
  });

  it("renders spawned sub-agents once in the chat, not in the composer", async () => {
    const helper1 = {
      threadId: "00000000-0000-4000-8000-000000000501",
      worktreeId,
      provider: "codex",
      status: "working",
      capabilities: {},
      name: "auth-audit",
      startedBy: hostId,
    } as ThreadProjection;
    const helper2 = {
      threadId: "00000000-0000-4000-8000-000000000502",
      worktreeId,
      provider: "claude-code",
      status: "idle",
      capabilities: {},
      name: "db-check",
      startedBy: hostId,
    } as ThreadProjection;
    const onOpenAgent = vi.fn();
    const subAgentHost = document.createElement("div");
    document.body.append(subAgentHost);
    const { container } = await render(projectionWith({ threads: [host, helper1, helper2] }), {
      onOpenAgent,
      subAgentHost,
    });
    await act(async () => button(container, "Open auth-audit")?.click());
    await act(async () => button(subAgentHost, "Open db-check")?.click());
    expect(onOpenAgent.mock.calls).toEqual([[helper1.threadId], [helper2.threadId]]);
    expect(container.querySelector(".sub-agents-card")?.textContent).toContain("auth-audit");
    expect(container.querySelector(".sub-agents-card")?.textContent).toContain("db-check");
    expect(container.querySelector(".composer-tray .sub-agents-tray")).toBeNull();
    expect(container.querySelector(".composer-below .room-bar")).toBeNull();
  });

  it("opens the agent that took a sub-agent's task over from an earlier message to that sub-agent", async () => {
    const onOpenAgent = vi.fn();
    const { container } = await render(
      projectionWith({
        threads: [
          host,
          {
            ...guest,
            joins: undefined,
            status: "working",
            nativeTaskId: "task",
            providerSessionId: "session",
          } as ThreadProjection,
        ],
        activities: [
          { threadId: hostId, activityId: "task", kind: "tool", title: "Agent", subAgent: "Review", status: "failed" },
        ] as RuntimeProjection["activities"],
        messages: [
          {
            messageId: "m1",
            threadId: hostId,
            role: "user",
            text: "For Review: hello",
            toSubAgent: { activityId: "task", name: "Review" },
          },
        ] as RuntimeProjection["messages"],
      }),
      { onOpenAgent },
    );
    await act(async () => button(container, "To Review: hello")?.click());
    expect(onOpenAgent).toHaveBeenCalledWith(guestId);
  });

  it("puts a turn's changes after the one line that stands for the turn", () => {
    const say = (id: string, turnId: string) =>
      ({ kind: "message", message: { messageId: id, threadId: hostId, role: "assistant", turnId, text: id } }) as const;
    const { after, unplaced } = placeCheckpoints(
      [say("a", "t0"), say("b", "t1")] as unknown as Parameters<typeof placeCheckpoints>[0],
      [{ turnId: "t1" }] as unknown as Parameters<typeof placeCheckpoints>[1],
      [{ kind: "item", index: 0, quiet: [1] }],
    );
    expect([...after.keys()]).toEqual([0]);
    expect(unplaced).toEqual([]);
  });

  it("shows a sub-agent's report as a collapsible handoff row, not the person's bubble, without ZLI's heading", async () => {
    const helper = {
      threadId: "00000000-0000-4000-8000-000000000406",
      worktreeId,
      provider: "codex",
      status: "idle",
      capabilities: {},
      name: "neon4",
      startedBy: hostId,
    } as ThreadProjection;
    const { container } = await render(
      projectionWith({
        threads: [host, helper],
        messages: [
          { messageId: "m1", threadId: ThreadId.parse(hostId), role: "user", text: "Ship it" },
          {
            messageId: "m2",
            threadId: ThreadId.parse(hostId),
            role: "agent",
            sourceThreadId: ThreadId.parse(helper.threadId),
            prompted: true,
            text: "Message from neon4, your sub-agent, working on branch main (reply to neon4):\n\nDocs are done.",
          },
        ],
      }),
    );
    const handoff = container.querySelector(".agent-handoff");
    expect(handoff?.querySelector(".agent-handoff-sender")?.textContent).toBe("neon4");
    expect(handoff?.querySelector(".agent-handoff-role")?.textContent).toBe("Sub-agent");
    expect(handoff?.querySelector(".agent-handoff-preview")?.textContent).toBe("Docs are done.");
    expect([...container.querySelectorAll(".chat-message-user")].map((node) => node.textContent)).not.toContain(
      "Docs are done.",
    );
  });
});

describe("ChatView sending to several agents when one of them misses it", () => {
  const foxId = "00000000-0000-4000-8000-000000000403";
  const fox = { ...guest, threadId: foxId, name: "Fox" } as ThreadProjection;
  const queued = (dispatched: Array<{ commandId?: string; command: Record<string, unknown> }>) =>
    dispatched.filter((request) => request.command.type === "thread.queue");

  /** A ChatView whose service answers through `answer`, and that can be closed and opened again. */
  async function open(
    projection: RuntimeProjection,
    dispatched: Array<{ commandId?: string; command: Record<string, unknown> }>,
    answer: (request: { commandId: string; command: Record<string, unknown> }) => Promise<unknown>,
  ) {
    const bridge = {
      runtime: {
        dispatch: async (request: { commandId: string; command: Record<string, unknown> }) => {
          dispatched.push(request);
          return answer(request);
        },
        getProjection: async () => projection,
        onProjection: () => () => undefined,
        attachTerminal: async () => ({ accepted: true }),
        onTerminal: () => () => undefined,
      },
    } as unknown as ZliBridge;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <RuntimeProvider bridge={bridge}>
          <ChatView
            projection={projection}
            thread={projection.threads[0] as ThreadProjection}
            worktree={projection.worktrees[0]}
            onOpenDiff={() => undefined}
            onRestart={() => undefined}
          />
        </RuntimeProvider>,
      );
    });
    return {
      container,
      close: async () => {
        await act(async () => root.unmount());
        container.remove();
      },
    };
  }

  /** What survives ZLI closing is what is in storage: the in-memory copies go. */
  const restart = () => {
    resetUnsentForTests();
    resetDeliveriesForTests();
    resetDraftsForTests();
  };

  afterEach(() => {
    restart();
    localStorage.clear();
  });

  const accepted = { commandId: "00000000-0000-4000-8000-000000000099", accepted: true as const };

  it("after a restart, sending the message again from the box reaches only the one that missed it", async () => {
    const projection = projectionWith({ threads: [host, guest, fox] });
    const dispatched: Array<{ commandId?: string; command: Record<string, unknown> }> = [];
    let foxDown = true;
    const first = await open(projection, dispatched, async (request) => {
      if (request.command.threadId === foxId && foxDown) throw new Error("Socket closed.");
      return accepted;
    });
    await type(first.container, "@Owl @Fox check the login fix");
    await act(async () => button(first.container, "Send")?.click());
    expect(queued(dispatched).map((request) => request.command.threadId)).toEqual([guestId, foxId]);
    expect(first.container.textContent).toContain(
      "Sent to @Owl. Not sent to @Fox: Socket closed. Retry sends it only to @Fox.",
    );
    // Nothing new was typed, so the message waits back in the box.
    expect(first.container.querySelector("textarea")?.value).toBe("@Owl @Fox check the login fix");
    const foxCommand = queued(dispatched)[1];

    await first.close();
    restart();
    foxDown = false;
    const second = await open(projection, dispatched, async () => accepted);
    expect(second.container.querySelector("textarea")?.value).toBe("@Owl @Fox check the login fix");
    await act(async () => button(second.container, "Send")?.click());
    const again = queued(dispatched).slice(2);
    expect(again.map((request) => request.command.threadId)).toEqual([foxId]);
    expect(again[0]?.commandId).toBe(foxCommand?.commandId);
    expect(again[0]?.command).toEqual(foxCommand?.command);
    expect(second.container.querySelector("textarea")?.value).toBe("");
    await second.close();
  });

  it("keeps a send that failed after its chat closed in the list, and Retry reaches only the one that missed it", async () => {
    const projection = projectionWith({ threads: [host, guest, fox] });
    const dispatched: Array<{ commandId?: string; command: Record<string, unknown> }> = [];
    let refuseFox: (() => void) | undefined;
    const first = await open(projection, dispatched, async (request) => {
      if (request.command.threadId !== foxId) return accepted;
      await new Promise<void>((resolve) => {
        refuseFox = resolve;
      });
      return {
        commandId: request.commandId,
        accepted: false as const,
        error: { code: "invalid_request", message: "Fox's queue is full.", retryable: false },
      };
    });
    await type(first.container, "@Owl @Fox run the tests");
    await act(async () => button(first.container, "Send")?.click());
    await vi.waitFor(() => expect(refuseFox).toBeDefined());
    await type(first.container, "and then the docs");
    await first.close();
    await act(async () => refuseFox?.());

    restart();
    const second = await open(projection, dispatched, async () => accepted);
    // The draft typed meanwhile is untouched; the failed message waits beside it.
    expect(second.container.querySelector("textarea")?.value).toBe("and then the docs");
    const retry = second.container.querySelector<HTMLButtonElement>('[aria-label="Retry: @Owl @Fox run the tests"]');
    expect(retry).not.toBeNull();
    await act(async () => retry?.click());
    const again = queued(dispatched).slice(2);
    expect(again.map((request) => request.command.threadId)).toEqual([foxId]);
    // A refused send is a fresh attempt under a new id.
    expect(again[0]?.commandId).not.toBe(queued(dispatched)[1]?.commandId);
    expect(second.container.querySelector('[aria-label="Messages not sent"]')).toBeNull();
    expect(second.container.querySelector("textarea")?.value).toBe("and then the docs");
    await second.close();
  });
});

describe("ChatView /export", () => {
  it("saves every message ZLI holds for the chat, not only the rows drawn on screen", async () => {
    const messages = Array.from({ length: 150 }, (_, index) => ({
      messageId: `m${index}`,
      threadId: hostId,
      role: index % 2 === 0 ? "user" : "assistant",
      text: `message ${index}`,
    })) as RuntimeProjection["messages"];
    const saved: Blob[] = [];
    const createObjectURL = vi.fn((blob: Blob) => {
      saved.push(blob);
      return "blob:export";
    });
    const original = { createObjectURL: URL.createObjectURL, revokeObjectURL: URL.revokeObjectURL };
    Object.assign(URL, { createObjectURL, revokeObjectURL: () => undefined });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    const { container } = await render(projectionWith({ messages }));
    // Only the newest rows are drawn.
    expect(container.textContent).not.toMatch(/message 5(?!\d)/u);
    await type(container, "/export");
    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(click).toHaveBeenCalledTimes(1);
    const markdown = await new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.readAsText(saved[0] as Blob);
    });
    expect(markdown).toContain("## You\n\nmessage 0\n");
    expect(markdown).toContain("message 149");
    expect(markdown.match(/^## /gmu)).toHaveLength(150);
    click.mockRestore();
    Object.assign(URL, original);
  });
});

describe("ChatView while an agent works without a word", () => {
  const busy = (minutesQuiet: number) =>
    ({
      ...host,
      status: "working",
      activeTurnId: "turn-1",
      updatedAt: new Date(Date.now() - minutesQuiet * 60_000).toISOString(),
    }) as ThreadProjection;

  it("says how long it has been quiet, leaves it running, and offers Stop", async () => {
    const { container, dispatched } = await render(projectionWith({ threads: [busy(9)] }));
    const note = container.querySelector(".chat-working-note");
    expect(note?.textContent).toBe("No output for 9 min");
    expect(dispatched.some((request) => request.command.type === "thread.interrupt")).toBe(false);
    await act(async () => container.querySelector<HTMLButtonElement>(".chat-working-action")?.click());
    expect(dispatched.at(-1)?.command).toMatchObject({ type: "thread.interrupt", threadId: hostId });
  });

  it("says nothing about a turn that is still writing", async () => {
    const { container } = await render(projectionWith({ threads: [busy(1)] }));
    expect(container.querySelector(".chat-working")).not.toBeNull();
    expect(container.querySelector(".chat-working-note")).toBeNull();
  });

  it("says the background service is out of reach instead of blaming the agent", async () => {
    const projection = projectionWith({ threads: [busy(9)] });
    let tell: ((connected: boolean) => void) | undefined;
    const bridge = {
      runtime: {
        dispatch: async () => ({ commandId: CommandId.parse("00000000-0000-4000-8000-000000000099"), accepted: true }),
        getProjection: async () => projection,
        onProjection: () => () => undefined,
        attachTerminal: async () => ({ accepted: true }),
        onTerminal: () => () => undefined,
        connected: async () => true,
        onConnection: (listener: (connected: boolean) => void) => {
          tell = listener;
          return () => undefined;
        },
      },
    } as unknown as ZliBridge;
    const container = document.createElement("div");
    document.body.append(container);
    await act(async () => {
      createRoot(container).render(
        <RuntimeProvider bridge={bridge}>
          <ChatView
            projection={projection}
            thread={projection.threads[0] as ThreadProjection}
            worktree={projection.worktrees[0]}
            onOpenDiff={() => undefined}
            onRestart={() => undefined}
          />
        </RuntimeProvider>,
      );
    });
    await act(async () => tell?.(false));
    const note = container.querySelector(".chat-working-note");
    expect(note?.textContent).toBe("Can't reach ZLI's background service. Reconnecting");
    expect(container.querySelector(".chat-working-action")).toBeNull();
    await act(async () => tell?.(true));
    expect(container.querySelector(".chat-working-note")?.textContent).toBe("No output for 9 min");
  });
});
