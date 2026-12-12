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
import { ChatView } from "./ChatView.js";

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
  await act(async () => {
    createRoot(container).render(
      <RuntimeProvider bridge={bridge}>
        <ChatView
          projection={projection}
          thread={projection.threads[0] as ThreadProjection}
          worktree={projection.worktrees[0]}
          onOpenDiff={() => undefined}
          onRestart={() => undefined}
          {...props}
        />
      </RuntimeProvider>,
    );
  });
  return { container, dispatched };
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

afterEach(() => {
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

  it("renders spawned sub-agents in the inline chat card and composer tray, not in the bottom bar", async () => {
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
    const { container } = await render(projectionWith({ threads: [host, helper1, helper2] }));
    expect(container.querySelector(".sub-agents-card")?.textContent).toContain("auth-audit");
    expect(container.querySelector(".sub-agents-card")?.textContent).toContain("db-check");
    expect(container.querySelector(".composer-tray .sub-agents-tray")?.textContent).toContain(
      "1 of 2 sub-agents working",
    );
    expect(container.querySelector(".composer-below .room-bar")).toBeNull();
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
