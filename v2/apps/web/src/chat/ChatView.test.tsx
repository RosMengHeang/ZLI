// @vitest-environment jsdom

import {
  BUDDY_CHAT,
  CommandId,
  EnvironmentId,
  ProjectId,
  type RuntimeProjection,
  type ThreadProjection,
} from "@zli-v2/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { resetAccountsStore } from "../accounts/accounts.js";
import { onIssueRequest } from "../issues/issueRequest.js";
import type { ZliBridge } from "../runtime/bridge.js";
import { RuntimeProvider } from "../runtime/RuntimeProvider.js";
import { chatSwitches } from "../sessions/chatSwitches.js";
import { updateAppSettings } from "../settings/appSettings.js";
import { ChatView } from "./ChatView.js";
import { resetKeptBoxesForTests } from "./Composer.js";
import { addCodeReference } from "./codeReferences.js";
import { readDraft, resetDraftsForTests, writeDraft } from "./drafts.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const projectId = ProjectId.parse("00000000-0000-4000-8000-000000000010");
const worktreeId = "00000000-0000-4000-8000-000000000011";
const threadId = "00000000-0000-4000-8000-000000000401";

const thread = {
  threadId,
  worktreeId,
  provider: "droid",
  status: "waiting",
  activeTurnId: "00000000-0000-4000-8000-000000000501",
  capabilities: {},
  permissionMode: "supervised",
} as ThreadProjection;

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
    threads: [thread],
    terminals: [],
    browserTabs: [],
    attention: [],
    lastSequence: 1,
    providers: [{ provider: "droid", displayName: "Droid", status: "found", path: "droid" }],
    ...overrides,
  };
}

async function render(
  projection: RuntimeProjection,
  onOpenDiff = vi.fn(),
  results: (command: Record<string, unknown>) => unknown = () => undefined,
  active = false,
  bridgeExtras: Partial<ZliBridge> = {},
  onSwitchAgent?: (provider: string, model: string | undefined) => Promise<string | undefined>,
) {
  const dispatched: Array<{ command: Record<string, unknown> }> = [];
  const bridge = {
    runtime: {
      dispatch: async (request: { command: Record<string, unknown> }) => {
        dispatched.push(request);
        return {
          commandId: CommandId.parse("00000000-0000-4000-8000-000000000099"),
          accepted: true as const,
          result: results(request.command),
        };
      },
      getProjection: async () => projection,
      onProjection: () => () => undefined,
      attachTerminal: async () => ({ accepted: true }),
      onTerminal: () => () => undefined,
    },
    ...bridgeExtras,
  } as unknown as ZliBridge;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(
      <RuntimeProvider bridge={bridge}>
        <ChatView
          projection={projection}
          thread={projection.threads[0] as ThreadProjection}
          worktree={projection.worktrees[0]}
          onOpenDiff={onOpenDiff}
          onRestart={() => undefined}
          onSwitchAgent={onSwitchAgent}
          active={active}
        />
      </RuntimeProvider>,
    );
  });
  return { container, dispatched, onOpenDiff };
}

/** Types into the message box, so Send shows even while the agent is working. */
async function typeDraft(container: HTMLElement, text: string) {
  const textarea = container.querySelector<HTMLTextAreaElement>("textarea");
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    setter?.call(textarea, text);
    textarea?.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const button = (container: HTMLElement, name: string) =>
  [...container.querySelectorAll("button")].find(
    (candidate) => candidate.textContent?.trim() === name || candidate.getAttribute("aria-label") === name,
  );

// Every chat is unmounted before the next test, so no React work is left to run once the test environment closes.
const roots: Root[] = [];
afterEach(() => {
  act(() => {
    for (const root of roots.splice(0)) root.unmount();
  });
  localStorage.clear();
  resetDraftsForTests();
  resetKeptBoxesForTests();
  document.body.replaceChildren();
});

describe("ChatView", () => {
  it("shows someone on a shared project that a buddy's chat is the host's, in place of its cards and message box", async () => {
    const request = { requestId: "r1", threadId, kind: "approval", payload: { toolName: "Bash" } };
    const show = (unattended: boolean, grant: Record<string, unknown>) =>
      render(
        projectionWith({
          threads: [{ ...thread, ...(unattended ? { unattended: true } : {}) } as ThreadProjection],
          requests: [request] as unknown as RuntimeProjection["requests"],
        }),
        undefined,
        undefined,
        false,
        { machine: { current: () => ({ kind: "peer", peerGrant: grant }) } } as unknown as Partial<ZliBridge>,
      );
    const project = { mode: "projects", projectIds: [projectId], permission: "collaborate" };
    const buddy = (await show(true, project)).container;
    expect(buddy.querySelector(".chat-dock")?.textContent).toBe(BUDDY_CHAT);
    expect(buddy.querySelector("textarea")).toBeNull();
    for (const [unattended, grant] of [
      [false, project],
      [true, { mode: "full" }],
    ] as const) {
      const { container } = await show(unattended, grant);
      expect(container.textContent).not.toContain(BUDDY_CHAT);
      expect(container.querySelector("textarea")).not.toBeNull();
    }
  });

  it("offers the signed-in agents' models before the first message and moves the chat to the one picked", async () => {
    const idle = { ...thread, status: "idle", activeTurnId: undefined } as ThreadProjection;
    const onSwitchAgent = vi.fn(async () => undefined);
    const { container } = await render(
      projectionWith({
        threads: [idle],
        providers: [
          { provider: "droid", displayName: "Droid", status: "found", path: "droid" },
          {
            provider: "claude-code",
            displayName: "Claude Code",
            status: "found",
            path: "claude",
            models: [{ id: "opus", label: "Opus" }],
            login: { status: "signed-in", method: "subscription", plan: "max" },
          },
          { provider: "gemini", displayName: "Gemini", status: "found", path: "gemini" },
          {
            provider: "codex",
            displayName: "Codex",
            status: "found",
            path: "codex",
            login: { status: "signed-out" },
          },
        ],
      }),
      vi.fn(),
      () => undefined,
      false,
      {},
      onSwitchAgent,
    );
    await act(async () => button(container, "Model: Auto")?.click());
    const agents = [...document.querySelectorAll<HTMLButtonElement>('[aria-label="Agent"] [role="option"]')];
    // Only agents that can run are offered: Gemini's login cannot be read and Codex is signed out, so both are left out.
    expect(agents.map((agent) => agent.dataset.label)).toEqual(["Droid", "Claude Code"]);
    expect(agents[1]?.textContent).toContain("Max");
    const models = () =>
      [...document.querySelectorAll<HTMLButtonElement>('[aria-label$=" models"] [role="option"]')].map(
        (option) => option.dataset.label,
      );
    expect(models()).toEqual(["Auto"]);
    await act(async () => agents[1]?.focus());
    expect(models()).toEqual(["Auto", "Opus"]);
    await act(async () =>
      [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')]
        .find((option) => option.dataset.label === "Opus")
        ?.click(),
    );
    expect(onSwitchAgent).toHaveBeenCalledWith("claude-code", "opus", undefined);
  });

  it("moves an idle chat to the agent picked at once, and waits for the reply while the agent works", async () => {
    const providers = [
      { provider: "droid", displayName: "Droid", status: "found", path: "droid" },
      {
        provider: "claude-code",
        displayName: "Claude Code",
        status: "found",
        path: "claude",
        models: [{ id: "opus", label: "Opus" }],
        login: { status: "signed-in", method: "subscription", plan: "pro" },
      },
    ] as RuntimeProjection["providers"];
    const messages = [
      { messageId: "m1", threadId, role: "user", text: "Check the cache" },
      { messageId: "m2", threadId, turnId: "t1", role: "assistant", text: "It is stale." },
    ] as RuntimeProjection["messages"];
    const agentNames = () =>
      [...document.querySelectorAll<HTMLButtonElement>('[aria-label="Agent"] [role="option"]')].map(
        (agent) => agent.dataset.label,
      );
    const onSwitchAgent = vi.fn(async () => undefined);
    const idle = await render(
      projectionWith({ threads: [{ ...thread, status: "idle", activeTurnId: undefined }], providers, messages }),
      vi.fn(),
      () => undefined,
      false,
      {},
      onSwitchAgent,
    );
    const trigger = idle.container.querySelector<HTMLButtonElement>(".composer-model");
    expect(trigger?.dataset.tooltip).toContain("goes with your next message");
    await act(async () => trigger?.click());
    expect(agentNames()).toEqual(["Droid", "Claude Code"]);
    await act(async () =>
      [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')]
        .find((option) => option.dataset.agent === "claude-code:")
        ?.focus(),
    );
    await act(async () =>
      [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')]
        .find((option) => option.dataset.label === "Opus")
        ?.click(),
    );
    // A started chat switches at once, with no confirmation in between.
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(onSwitchAgent).toHaveBeenCalledWith("claude-code", "opus", undefined);

    const busy = await render(
      projectionWith({ threads: [{ ...thread, status: "working" }], providers, messages }),
      vi.fn(),
      () => undefined,
      false,
      {},
      onSwitchAgent,
    );
    onTestFinished(() => void chatSwitches.cancel(threadId));
    onSwitchAgent.mockClear();
    await act(async () => busy.container.querySelector<HTMLButtonElement>(".composer-model")?.click());
    await act(async () =>
      [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')]
        .find((option) => option.dataset.agent === "claude-code:")
        ?.focus(),
    );
    await act(async () =>
      [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')]
        .find((option) => option.dataset.label === "Opus")
        ?.click(),
    );
    expect(onSwitchAgent).not.toHaveBeenCalled();
    const line = () => busy.container.querySelector(".switch-line");
    expect(line()?.textContent).toContain("Switches to Claude Code · Opus when this reply is done");

    // Text sent meanwhile is for the new agent, so the current one never gets it.
    await typeDraft(busy.container, "Then add tests");
    await act(async () => busy.container.querySelector<HTMLButtonElement>(".send-button")?.click());
    expect(busy.dispatched.filter(({ command }) => command.type === "thread.queue")).toEqual([]);
    expect(line()?.textContent).toContain("Then sends: Then add tests");

    await act(async () => button(busy.container, "Switch now")?.click());
    expect(chatSwitches.get(threadId)).toMatchObject({ provider: "claude-code", model: "opus", now: true });
    chatSwitches.update(threadId, { now: undefined });
    await act(async () => button(busy.container, "Cancel")?.click());
    expect(line()).toBeNull();
    expect(busy.container.querySelector("textarea")?.value).toContain("Then add tests");
  });

  it("names the account a waiting switch moves to", async () => {
    resetAccountsStore();
    onTestFinished(() => {
      chatSwitches.cancel(threadId);
      resetAccountsStore();
    });
    const providers = [
      {
        provider: "droid",
        displayName: "Droid",
        status: "found",
        path: "droid",
        models: [{ id: "opus", label: "Opus" }],
      },
    ] as RuntimeProjection["providers"];
    const accounts = ["helen", "henry"].map((label) => ({
      id: `acc-${label}`,
      provider: "droid",
      label,
      kind: "sign-in",
    }));
    const { container } = await render(
      projectionWith({
        threads: [{ ...thread, status: "working", accountId: "acc-helen" } as ThreadProjection],
        providers,
      }),
      vi.fn(),
      (command) => (command.type === "accounts.list" ? { accounts } : undefined),
      false,
      {},
      vi.fn(async () => undefined),
    );
    await act(async () => container.querySelector<HTMLButtonElement>(".composer-model")?.click());
    await act(async () => document.querySelector<HTMLElement>('[data-agent="droid:acc-henry"]')?.click());
    await act(async () => document.querySelector<HTMLElement>('.agent-model-models [data-label="Opus"]')?.click());
    expect(container.querySelector(".switch-line")?.textContent).toContain("Switches to Droid · henry · Opus");
    expect(chatSwitches.get(threadId)).toMatchObject({ accountId: "acc-henry" });
  });

  it("says a permission picked during a reply waits, and applies it at once when asked", async () => {
    const { container, dispatched } = await render(
      projectionWith({
        threads: [
          { ...thread, status: "working", capabilities: { permissionSwitch: "in-session" } } as ThreadProjection,
        ],
      }),
    );
    expect(container.querySelector(".switch-line")).toBeNull();
    await act(async () => button(container, "Permissions: Edit files")?.click());
    await act(async () => document.querySelectorAll<HTMLButtonElement>('[role="listbox"] [role="option"]')[0]?.click());
    expect(container.querySelector(".switch-line")?.textContent).toContain("Read only from your next message");
    await act(async () => button(container, "Switch now")?.click());
    expect(
      dispatched.map(({ command }) => command).filter((command) => String(command.type).startsWith("thread.")),
    ).toEqual([expect.objectContaining({ type: "thread.queue", permissionMode: "read-only", steer: true })]);
  });

  it("stops the reply for a new reasoning level, since a steer would keep the old one", async () => {
    const { container, dispatched } = await render(
      projectionWith({
        threads: [
          {
            ...thread,
            status: "working",
            reasoningEffort: "medium",
            capabilities: { steering: "native", reasoningEfforts: ["low", "medium", "high"] },
          } as ThreadProjection,
        ],
      }),
    );
    await act(async () => container.querySelector<HTMLButtonElement>(".composer-model")?.click());
    await act(async () =>
      [...document.querySelectorAll<HTMLButtonElement>(".agent-model-thinking button")]
        .find((option) => option.textContent?.trim() === "High")
        ?.click(),
    );
    expect(container.querySelector(".switch-line")?.textContent).toContain("High reasoning from your next message");
    await act(async () => button(container, "Switch now")?.click());
    const sent = dispatched
      .map(({ command }) => command)
      .filter((command) => String(command.type).startsWith("thread."));
    expect(sent.map((command) => command.type)).toEqual(["thread.queue", "thread.interrupt"]);
    expect(sent[0]).toMatchObject({ reasoningEffort: "high" });
    expect(sent[0]?.steer).toBeUndefined();
  });

  it("shows why a switch failed, and keeps the unsent message until the person decides", async () => {
    const file = { name: "shot.png", mimeType: "image/png" as const, dataBase64: "QUJD" };
    chatSwitches.set({
      threadId,
      provider: "codex",
      label: "Codex",
      held: [{ text: "Then add tests", files: [file] }],
    });
    chatSwitches.fail(threadId, "Codex did not start.");
    const { container } = await render(
      projectionWith({ threads: [{ ...thread, status: "stopped", providerSessionId: "p" } as ThreadProjection] }),
    );
    const line = () => container.querySelector(".switch-line")?.textContent;
    expect(line()).toContain("Could not switch to Codex. Codex did not start.");
    expect(line()).toContain("Not sent yet: Then add tests (1 file)");
    await act(async () => button(container, "Try again")?.click());
    expect(chatSwitches.get(threadId)?.failed).toBeUndefined();
    expect(line()).toContain("Switches to Codex");

    // Cancel puts the text and the file back in the message box.
    await act(async () => button(container, "Cancel")?.click());
    expect(container.querySelector("textarea")?.value).toBe("Then add tests");
    expect(container.querySelectorAll(".composer-attachments > li")).toHaveLength(1);
    expect(chatSwitches.get(threadId)).toBeUndefined();

    // Moving to another agent opens a new message box for the chat, which still has both.
    await act(async () => roots.splice(0)[0]?.unmount());
    const moved = await render(projectionWith({ threads: [{ ...thread, status: "idle" }] }));
    expect(moved.container.querySelector("textarea")?.value).toBe("Then add tests");
    expect(moved.container.querySelectorAll(".composer-attachments > li")).toHaveLength(1);
  });

  it("tells the person to sign in when the chat's agent is signed out", async () => {
    const { container } = await render(
      projectionWith({
        providers: [
          { provider: "codex", displayName: "Codex", status: "found", path: "codex", login: { status: "signed-out" } },
        ],
        threads: [{ ...thread, provider: "codex" } as ThreadProjection],
      }),
    );
    const notice = container.querySelector(".chat-sign-in");
    expect(notice?.textContent).toContain("Codex is not signed in");
    expect(notice?.querySelector("code")?.textContent).toBe("codex login");
    expect(button(container, "Check again")).toBeDefined();
    expect(button(container, "Providers")).toBeDefined();
    // The message box still takes typing, but nothing can be sent until the agent can run.
    await typeDraft(container, "Fix the login bug");
    expect(container.querySelector<HTMLButtonElement>(".send-button")?.disabled).toBe(true);
  });

  it("says the agent has no active plan when its last run said so, and lets the person try again", async () => {
    const { container } = await render(
      projectionWith({
        providers: [
          {
            provider: "codex",
            displayName: "Codex",
            status: "found",
            path: "codex",
            login: { status: "signed-in", method: "subscription", email: "kim@example.com", plan: "free" },
            problem: { kind: "no-plan", message: "Upgrade to Plus to use Codex.", at: "2026-11-12T10:00:00.000Z" },
          },
        ],
        threads: [{ ...thread, provider: "codex" } as ThreadProjection],
      }),
    );
    const notice = container.querySelector(".chat-sign-in");
    expect(notice?.textContent).toContain("Codex has no active plan");
    expect(notice?.textContent).toContain("“Upgrade to Plus to use Codex.”");
    expect(button(container, "Try again")).toBeDefined();
    await typeDraft(container, "Fix the login bug");
    expect(container.querySelector<HTMLButtonElement>(".send-button")?.disabled).toBe(true);
  });

  it("keeps the composer for a stopped chat that can resume, and offers New chat otherwise", async () => {
    const stopped = { ...thread, status: "stopped", providerSessionId: "conv-1" } as ThreadProjection;
    const resumable = await render(projectionWith({ threads: [stopped] }));
    // A stopped chat says nothing about being stopped; the message box is the way on.
    expect(resumable.container.querySelector(".chat-note")).toBeNull();
    expect(resumable.container.querySelector('textarea[aria-label="Message Droid"]')).not.toBeNull();
    expect(button(resumable.container, "New chat")).toBeUndefined();
    document.body.replaceChildren();

    const { providerSessionId: _id, ...withoutId } = stopped;
    const ended = await render(projectionWith({ threads: [withoutId as ThreadProjection] }));
    expect(ended.container.querySelector(".chat-note")).toBeNull();
    expect(ended.container.querySelector('textarea[aria-label="Message Droid"]')).toBeNull();
    expect(button(ended.container, "New chat")).toBeDefined();
  });

  it("shows the turn's work log and changed files, and opens a diff from them", async () => {
    const turnId = thread.activeTurnId as string;
    const { container, onOpenDiff } = await render(
      projectionWith({
        messages: [
          { messageId: "m1", threadId, turnId, role: "user", text: "Rename the helper" },
          { messageId: "m2", threadId, turnId, role: "assistant", text: "Renamed **helper**." },
        ] as RuntimeProjection["messages"],
        activities: [
          { activityId: "a1", threadId, turnId, kind: "command", title: "npm test", status: "completed" },
          {
            activityId: "a2",
            threadId,
            turnId,
            kind: "file-edit",
            title: "Edit src/helper.ts",
            status: "completed",
            files: ["src/helper.ts"],
          },
        ] as RuntimeProjection["activities"],
      }),
    );
    expect(container.querySelector('[aria-label="Steps"]')?.textContent).toContain("npm test");
    const changed = container.querySelector('[aria-label="Changed files"]');
    expect(changed?.textContent).toContain("1 file changed");
    expect(container.querySelector(".markdown strong")?.textContent).toBe("helper");
    await act(async () => button(container, "Open diff")?.click());
    expect(onOpenDiff).toHaveBeenCalledWith();
    await act(async () => changed?.querySelector<HTMLButtonElement>("li button")?.click());
    expect(onOpenDiff).toHaveBeenLastCalledWith("src/helper.ts");
  });

  it("offers a sign-in for the latest call that needed one, and hides it on Not now", async () => {
    const turnId = thread.activeTurnId as string;
    const linear = {
      name: "linear",
      enabled: true,
      transport: "http",
      url: "https://mcp.linear.app/mcp",
      headers: {},
      oauth: true,
    };
    const { container, dispatched } = await render(
      projectionWith({
        threads: [{ ...thread, status: "idle" }],
        activities: [
          {
            activityId: "a1",
            threadId,
            turnId,
            kind: "tool",
            title: "list_issues",
            status: "failed",
            connector: { server: "linear", reason: "sign-in" },
          },
        ] as RuntimeProjection["activities"],
      }),
      vi.fn(),
      (command) =>
        command.type === "mcp.list"
          ? {
              servers: [linear],
              agentAccess: "full",
              signIns: [{ name: "linear", url: linear.url, signedIn: false }],
            }
          : undefined,
    );
    expect(dispatched.map((request) => request.command.type)).toContain("mcp.list");
    expect(container.querySelector(".chat-connector")?.textContent).toContain("Linear needs you to sign in");
    await act(async () => button(container, "Not now")?.click());
    expect(container.querySelector(".chat-connector")).toBeNull();
  });

  it("places steps inside the reply, shows the running step, and stops the turn", async () => {
    const turnId = thread.activeTurnId as string;
    const { container, dispatched } = await render(
      projectionWith({
        threads: [{ ...thread, status: "working" }],
        messages: [
          { messageId: "m1", threadId, turnId, role: "user", text: "Fix the tests" },
          { messageId: "m2", threadId, turnId, role: "assistant", text: "Looking first.Fixed the helper." },
        ] as RuntimeProjection["messages"],
        activities: [
          {
            activityId: "a1",
            threadId,
            turnId,
            kind: "file-edit",
            title: "Edit src/helper.ts",
            status: "completed",
            files: ["src/helper.ts"],
            lines: { added: 3, removed: 1 },
            textOffset: 14,
          },
          {
            activityId: "a2",
            threadId,
            turnId,
            kind: "command",
            title: "Run the tests",
            command: "npm test",
            status: "running",
            textOffset: 31,
          },
        ] as unknown as RuntimeProjection["activities"],
      }),
    );
    const order = [...container.querySelectorAll(".chat-message-assistant, .work-steps")].map((node) =>
      node.classList.contains("work-steps") ? `steps:${node.textContent}` : node.textContent,
    );
    expect(order).toEqual([
      "Looking first.",
      "steps:Edit 4 lines helper.ts+3-1",
      "Fixed the helper.",
      "steps:Run the tests",
    ]);
    expect(container.querySelector(".chat-working-label")?.textContent).toBe("Run the tests");
    expect(container.querySelector(".step.is-running .shimmer-text")?.textContent).toBe("Run the tests");
    expect(container.querySelector(".step.is-running .spinner")).toBeNull();
    await act(async () => button(container, "Stop Droid")?.click());
    expect(dispatched.at(-1)?.command).toMatchObject({ type: "thread.interrupt", threadId, turnId });
  });

  it("lists a turn's changed files with their diff and restores the files after confirming", async () => {
    const turnId = "provider-turn-7";
    const checkpointId = "00000000-0000-4000-8000-000000000777";
    const patch = ["diff --git a/README.md b/README.md", "@@ -1 +1 @@", "-base", "+changed", ""].join("\n");
    const { container, dispatched } = await render(
      projectionWith({
        threads: [{ ...thread, status: "idle" }],
        messages: [
          { messageId: "m1", threadId, role: "user", text: "Update the readme" },
          { messageId: "m2", threadId, turnId, role: "assistant", text: "Updated it." },
          { messageId: "m3", threadId, role: "user", text: "Thanks" },
        ] as RuntimeProjection["messages"],
        checkpoints: [
          {
            checkpointId,
            threadId,
            worktreeId,
            turnId,
            startTree: "a".repeat(40),
            endTree: "b".repeat(40),
            files: [
              { path: "README.md", kind: "modified", additions: 1, deletions: 1, binary: false },
              { path: "docs/new.md", kind: "added", additions: 4, deletions: 0, binary: false },
            ],
            fileCount: 2,
            additions: 5,
            deletions: 1,
          },
        ] as RuntimeProjection["checkpoints"],
      }),
      vi.fn(),
      (command) =>
        command.type === "checkpoint.diff"
          ? { path: "README.md", binary: false, patch, truncated: false }
          : { changedFiles: 2 },
    );
    const changes = container.querySelector<HTMLElement>('[aria-label="Changes in this turn"]');
    expect(changes?.textContent).toContain("2 files changed");
    // The card follows the turn's reply, before the next message.
    const order = [...container.querySelectorAll(".chat-message, .turn-changes")].map((node) => node.className);
    expect(order).toEqual([
      "chat-message chat-message-user",
      "chat-message chat-message-assistant",
      "turn-changes",
      "chat-message chat-message-user",
    ]);
    await act(async () => changes?.querySelector<HTMLButtonElement>(".turn-file")?.click());
    expect(dispatched.at(-1)?.command).toEqual({ type: "checkpoint.diff", checkpointId, path: "README.md" });
    const diff = container.querySelector('[aria-label="Diff for README.md"]');
    expect([...(diff?.querySelectorAll(".diff-line") ?? [])].map((line) => line.className)).toEqual([
      "diff-line is-hunk",
      "diff-line is-del",
      "diff-line is-add",
    ]);
    // The lines take review comments like the Changes panel.
    expect(diff?.querySelector('[role="listbox"]')?.getAttribute("aria-label")).toBe("Lines of README.md");

    await act(async () => button(changes as HTMLElement, "Restore")?.click());
    const dialog = document.querySelector('[role="dialog"][aria-label="Restore files"]');
    expect(dialog?.textContent).toContain("This turn changed 2 files.");
    await act(async () => button(dialog as HTMLElement, "Restore files")?.click());
    expect(dispatched.at(-1)?.command).toEqual({ type: "checkpoint.restore", checkpointId });
    expect(document.querySelector('[aria-label="Restore files"]')).toBeNull();
  });

  it("shows a turn's first four changed files and the rest on request", async () => {
    const turnId = "provider-turn-8";
    const paths = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts"];
    const { container } = await render(
      projectionWith({
        threads: [{ ...thread, status: "idle" }],
        messages: [
          { messageId: "m1", threadId, role: "user", text: "Refactor" },
          { messageId: "m2", threadId, turnId, role: "assistant", text: "Done." },
        ] as RuntimeProjection["messages"],
        checkpoints: [
          {
            checkpointId: "00000000-0000-4000-8000-000000000888",
            threadId,
            worktreeId,
            turnId,
            startTree: "a".repeat(40),
            endTree: "b".repeat(40),
            files: paths.map((path) => ({ path, kind: "modified", additions: 1, deletions: 0, binary: false })),
            fileCount: 7,
            additions: 6,
            deletions: 0,
          },
        ] as RuntimeProjection["checkpoints"],
      }),
    );
    const changes = container.querySelector<HTMLElement>('[aria-label="Changes in this turn"]') as HTMLElement;
    const listed = () => [...changes.querySelectorAll(".turn-file-name")].map((node) => node.textContent);
    expect(listed()).toEqual(["a.ts", "b.ts", "c.ts", "d.ts"]);
    expect(changes.querySelector(".turn-changes-more")).toBeNull();
    const toggle = button(changes, "Show all 7 files") as HTMLButtonElement;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await act(async () => toggle.click());
    expect(listed()).toEqual(paths);
    expect(changes.querySelector(".turn-changes-more")?.textContent).toBe("and 1 more");
    await act(async () => button(changes, "Show fewer")?.click());
    expect(listed()).toHaveLength(4);
  });

  it("blocks restoring while an agent in the worktree is working", async () => {
    const { container } = await render(
      projectionWith({
        threads: [{ ...thread, status: "working" }],
        messages: [
          { messageId: "m2", threadId, turnId: "t1", role: "assistant", text: "Done." },
        ] as RuntimeProjection["messages"],
        checkpoints: [
          {
            checkpointId: "00000000-0000-4000-8000-000000000778",
            threadId,
            worktreeId,
            turnId: "t1",
            startTree: "a".repeat(40),
            endTree: "b".repeat(40),
            files: [{ path: "a.ts", kind: "modified", additions: 1, deletions: 0, binary: false }],
            fileCount: 1,
            additions: 1,
            deletions: 0,
          },
        ] as RuntimeProjection["checkpoints"],
      }),
    );
    expect(button(container, "Restore")?.disabled).toBe(true);
  });

  it("answers an approval request", async () => {
    const { container, dispatched } = await render(
      projectionWith({
        requests: [
          { requestId: "r1", threadId, kind: "approval", payload: { command: "rm -rf build" } },
        ] as unknown as RuntimeProjection["requests"],
      }),
    );
    expect(container.querySelector('[aria-label="Approval request"]')?.textContent).toContain("rm -rf build");
    await act(async () => button(container, "Approve")?.click());
    expect(dispatched.at(-1)?.command).toEqual({
      type: "thread.respond",
      threadId,
      requestId: "r1",
      decision: { approved: true },
    });
  });

  it("shows the error when responding to an approval request is rejected", async () => {
    const projection = projectionWith({
      requests: [
        { requestId: "r1", threadId, kind: "approval", payload: { command: "ls" } },
      ] as unknown as RuntimeProjection["requests"],
    });
    const { container } = await render(projection, undefined, undefined, false, {
      runtime: {
        dispatch: async () => ({
          commandId: CommandId.parse("00000000-0000-4000-8000-000000000099"),
          accepted: false as const,
          error: { code: "invalid_state", message: "Approval request expired." },
        }),
        getProjection: async () => projection,
        onProjection: () => () => undefined,
        attachTerminal: async () => ({ accepted: true }),
        onTerminal: () => () => undefined,
      },
    } as unknown as Partial<ZliBridge>);
    await act(async () => button(container, "Approve")?.click());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Approval request expired.");
  });

  it("shows the error when responding to an approval request throws", async () => {
    const projection = projectionWith({
      requests: [
        { requestId: "r1", threadId, kind: "approval", payload: { command: "ls" } },
      ] as unknown as RuntimeProjection["requests"],
    });
    const { container } = await render(projection, undefined, undefined, false, {
      runtime: {
        dispatch: async () => {
          throw new Error("Runtime is not ready.");
        },
        getProjection: async () => projection,
        onProjection: () => () => undefined,
        attachTerminal: async () => ({ accepted: true }),
        onTerminal: () => () => undefined,
      },
    } as unknown as Partial<ZliBridge>);
    await act(async () => button(container, "Approve")?.click());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Runtime is not ready.");
  });

  it("moves the unsent text to the chat's session id when it arrives, leaving nothing under the thread id", async () => {
    const idle = { ...thread, status: "idle" } as ThreadProjection;
    const projection = projectionWith({ threads: [idle] });
    const bridge = {
      runtime: {
        dispatch: async () => ({ commandId: CommandId.parse("00000000-0000-4000-8000-000000000099"), accepted: true }),
        getProjection: async () => projection,
        onProjection: () => () => undefined,
        attachTerminal: async () => ({ accepted: true }),
        onTerminal: () => () => undefined,
      },
    } as unknown as ZliBridge;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    onTestFinished(() => act(() => root.unmount()));
    const view = (current: ThreadProjection) => (
      <RuntimeProvider bridge={bridge}>
        <ChatView
          projection={projection}
          thread={current}
          worktree={projection.worktrees[0]}
          onOpenDiff={vi.fn()}
          onRestart={() => undefined}
        />
      </RuntimeProvider>
    );
    await act(async () => root.render(view(idle)));
    const textarea = container.querySelector<HTMLTextAreaElement>("textarea");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(textarea, "still typing");
      textarea?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(readDraft(threadId)).toBe("still typing");
    await act(async () => root.render(view({ ...idle, sessionId: "session-arrived" } as ThreadProjection)));
    expect(readDraft(threadId)).toBe("");
    expect(readDraft("session-arrived")).toBe("still typing");
    expect(container.querySelector("textarea")?.value).toBe("still typing");
  });

  it("sends composer text and shows the session's permission mode", async () => {
    const { container, dispatched } = await render(projectionWith({ threads: [{ ...thread, status: "idle" }] }));
    expect(container.querySelector(".composer-badge")?.textContent).toContain("Edit files");
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message Droid"]');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(textarea, "run the tests");
      textarea?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button(container, "Send")?.click());
    expect(dispatched.at(-1)?.command).toEqual({
      type: "thread.queue",
      queueId: expect.any(String),
      threadId,
      text: "run the tests",
    });
  });

  it("shows a chat that moved to another agent as one conversation, and brings the new agent up to date", async () => {
    const takeover = {
      ...thread,
      threadId: "00000000-0000-4000-8000-000000000402",
      provider: "claude-code",
      status: "idle",
      activeTurnId: undefined,
      model: "opus",
      continues: threadId,
    } as ThreadProjection;
    const { container, dispatched } = await render(
      projectionWith({
        threads: [
          takeover,
          { ...thread, status: "stopped", activeTurnId: undefined },
          {
            ...thread,
            threadId: "00000000-0000-4000-8000-000000000403",
            name: "Check cache",
            startedBy: threadId,
            status: "working",
          } as ThreadProjection,
        ],
        providers: [
          { provider: "droid", displayName: "Droid", status: "found", path: "droid" },
          {
            provider: "claude-code",
            displayName: "Claude Code",
            status: "found",
            path: "claude",
            models: [{ id: "opus", label: "Opus" }],
          },
        ],
        messages: [
          { messageId: "m1", threadId, role: "user", text: "Why is the home page stale?" },
          { messageId: "m2", threadId, turnId: "t1", role: "assistant", text: "Its cached copy is a day old." },
        ] as RuntimeProjection["messages"],
      }),
    );
    expect([...container.querySelectorAll(".chat-message-user, .chat-switch")].map((row) => row.textContent)).toEqual(
      expect.arrayContaining([expect.stringContaining("Why is the home page stale?")]),
    );
    expect(container.querySelector(".chat-switch .sr-only")?.textContent).toBe(
      "Switched from Droid to Claude Code · Opus",
    );
    // On screen the rule shows each agent's mark with its model: Droid, then Claude Code on Opus.
    expect(
      [...container.querySelectorAll<HTMLElement>(".chat-switch-end")].map((end) => [
        end.dataset.provider,
        end.textContent,
      ]),
    ).toEqual([
      ["droid", "Droid"],
      ["claude-code", "Opus"],
    ]);
    expect(container.textContent).toContain("Its cached copy is a day old.");
    // Nothing was sent when the chat moved: the new agent waits for the person.
    expect(dispatched.filter((entry) => String(entry.command.type).startsWith("thread."))).toEqual([]);

    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message Claude Code"]');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(textarea, "Redeploy it");
      textarea?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button(container, "Send")?.click());
    const sent = dispatched.at(-1)?.command as { text: string; context?: string; threadId: string };
    expect(sent.threadId).toBe(takeover.threadId);
    expect(sent.text).toBe("Redeploy it");
    expect(sent.context).toContain("You are taking over this chat from Droid");
    expect(sent.context).toContain("## User\n\nWhy is the home page stale?");
    expect(sent.context).toContain("## Droid\n\nIts cached copy is a day old.");
    expect(sent.context).toContain("Do not recreate them");
    expect(sent.context).toContain("Check cache (00000000-0000-4000-8000-000000000403): working");
  });

  it("hands the new agent a brief with the commit git reports, and its claims kept apart from what ZLI saw", async () => {
    const takeover = {
      ...thread,
      threadId: "00000000-0000-4000-8000-000000000402",
      provider: "claude-code",
      status: "idle",
      activeTurnId: undefined,
      continues: threadId,
    } as ThreadProjection;
    const { container, dispatched } = await render(
      projectionWith({
        threads: [takeover, { ...thread, status: "stopped", activeTurnId: undefined }],
        providers: [
          { provider: "droid", displayName: "Droid", status: "found", path: "droid" },
          { provider: "claude-code", displayName: "Claude Code", status: "found", path: "claude" },
        ],
        messages: [
          { messageId: "m1", threadId, role: "user", text: "Make the cache refresh hourly" },
          { messageId: "m2", threadId, turnId: "t1", role: "assistant", text: "Done, and the tests pass." },
        ] as RuntimeProjection["messages"],
        activities: [
          {
            activityId: "a1",
            threadId,
            turnId: "t1",
            kind: "command",
            title: "pnpm test",
            command: "pnpm test",
            status: "failed",
            detail: "1 failed",
          },
        ] as RuntimeProjection["activities"],
      }),
      vi.fn(),
      (command) => (command.type === "project.branch" ? { git: true, branch: "main", commit: "f00ba47" } : undefined),
    );
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message Claude Code"]');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(textarea, "Carry on");
      textarea?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button(container, "Send")?.click());
    expect(dispatched.find((entry) => entry.command.type === "project.branch")?.command).toMatchObject({
      projectId,
      worktreeId,
    });
    const context = String(dispatched.at(-1)?.command.context);
    expect(context).toContain("Branch: main, commit f00ba47.");
    expect(context).toContain("- `pnpm test` failed: 1 failed");
    expect(context).toMatch(/### Claimed by the earlier agent[\s\S]*> Done, and the tests pass\./u);
    expect(context).toContain("Original request:\n> Make the cache refresh hourly");
  });

  it("attaches files, a window, or an issue from the + menu", async () => {
    const sources = vi.fn(async () => []);
    const { container } = await render(
      projectionWith({ threads: [{ ...thread, status: "idle" }] }),
      vi.fn(),
      () => undefined,
      false,
      { capture: { sources, take: vi.fn() } },
    );
    expect(button(container, "Add files and more")).toBeUndefined();
    const attach = button(container, "Add");
    expect(attach?.getAttribute("aria-haspopup")).toBe("menu");
    const items = () => [...document.querySelectorAll<HTMLButtonElement>('[role="menu"] [role="menuitem"]')];
    await act(async () => attach?.click());
    // The attach items lead the menu; the other agents and Best of N follow them.
    expect(
      items()
        .slice(0, 3)
        .map((item) => item.querySelector(".menu-item-label")?.textContent),
    ).toEqual(["Files", "A window", "An issue"]);
    // An issue is picked by the app shell, which hears the request and opens its issue picker.
    const asked = vi.fn();
    const stop = onIssueRequest(asked);
    await act(async () => items()[2]?.click());
    stop();
    expect(asked).toHaveBeenCalledTimes(1);
    await act(async () => attach?.click());

    const pickFiles = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => undefined);
    await act(async () => items()[0]?.click());
    expect(pickFiles).toHaveBeenCalledTimes(1);
    pickFiles.mockRestore();
    expect(document.querySelector('[role="menu"]')).toBeNull();

    await act(async () => attach?.click());
    await act(async () => items()[1]?.click());
    // The window picker loads on first use.
    for (let tick = 0; tick < 50 && !container.querySelector('section[aria-label="Attach a window"]'); tick += 1)
      await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
    expect(container.querySelector('section[aria-label="Attach a window"]')).not.toBeNull();
    expect(sources).toHaveBeenCalledTimes(1);
  });

  it("dims an unset model, marks it with the agent's logo, and tints only the Full access lock", async () => {
    const { container } = await render(
      projectionWith({ threads: [{ ...thread, status: "idle", permissionMode: "full-access" }] }),
    );
    const model = button(container, "Model: Auto");
    expect(model?.classList.contains("is-default")).toBe(true);
    expect(model?.querySelector(`.provider-mark-${thread.provider}`)).not.toBeNull();
    const badge = container.querySelector(".composer-badge");
    expect(badge?.querySelector(".permission-icon")?.getAttribute("class")).toContain("is-full-access");
    expect(badge?.getAttribute("data-tooltip")).toContain("without asking");
  });

  it("sends file references from the Files panel ahead of the message, then clears them", async () => {
    const { container, dispatched } = await render(projectionWith({ threads: [{ ...thread, status: "idle" }] }));
    await act(async () => {
      addCodeReference(threadId, {
        path: "src/app.ts",
        startLine: 3,
        endLine: 4,
        snippet: "const a = 1;\nconst b = 2;",
      });
      addCodeReference(threadId, { path: "README.md" });
    });
    const chips = () => [...container.querySelectorAll(".composer-attachments li")].map((item) => item.textContent);
    expect(chips()).toEqual(["app.ts:3-4src", "README.mdWorktree root"]);
    await act(async () => button(container, "Remove README.md")?.click());
    expect(chips()).toEqual(["app.ts:3-4src"]);

    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message Droid"]');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(textarea, "Why two constants?");
      textarea?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button(container, "Send")?.click());
    expect(dispatched.at(-1)?.command).toMatchObject({
      type: "thread.queue",
      text: "`src/app.ts` lines 3-4:\n```ts\nconst a = 1;\nconst b = 2;\n```\n\nWhy two constants?",
    });
    expect(chips()).toEqual([]);
  });

  it("attaches picked and dropped files as cards and sends their paths after the message", async () => {
    const pdf = "C:\\Users\\USER\\Downloads\\Ros MengHeang (1).pdf";
    const sheet = "C:\\Users\\USER\\Desktop\\budget.xlsx";
    const paths = new Map<File, string>();
    // The composer asks the desktop app for a dropped file's path, which only it can see.
    vi.stubGlobal("zli", { pathForFile: (file: File) => paths.get(file) ?? "" });
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const { container, dispatched } = await render(projectionWith({ threads: [{ ...thread, status: "idle" }] }));
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message Droid"]');
    const picked = new File(["%PDF-1.7"], "Ros MengHeang (1).pdf", { type: "application/pdf" });
    paths.set(picked, pdf);
    const input = container.querySelector<HTMLInputElement>('input[type="file"]');
    await act(async () => {
      Object.defineProperty(input, "files", { configurable: true, value: [picked] });
      input?.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(textarea?.value).toBe("");
    const cards = () =>
      [...container.querySelectorAll(".composer-attachments li")].map((item) => [
        item.querySelector(".file-badge")?.textContent,
        item.querySelector(".composer-attachment-label")?.textContent,
      ]);
    expect(cards()).toEqual([["pdf", "Ros MengHeang (1).pdfDownloads · 8 bytes"]]);

    const dropped = new File(["xlsx"], "budget.xlsx", { type: "" });
    paths.set(dropped, sheet);
    const form = container.querySelector<HTMLFormElement>("form.composer");
    const drag = (type: string, files: File[] = []) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, "dataTransfer", { value: { types: ["Files"], files } });
      form?.dispatchEvent(event);
    };
    await act(async () => drag("dragenter"));
    expect(container.querySelector(".composer-drop")?.textContent).toBe("Drop to attach");
    await act(async () => drag("drop", [dropped, picked]));
    expect(container.querySelector(".composer-drop")).toBeNull();
    expect(textarea?.value).toBe("");
    expect(cards().map(([badge]) => badge)).toEqual(["pdf", "xlsx"]);

    // An image tile shows only its picture, but its name stays in the list for screen readers.
    const image = new File(["png"], "window.png", { type: "image/png" });
    await act(async () => drag("drop", [image]));
    expect(container.querySelector(".composer-attachment.is-image")?.textContent).toBe("window.png");
    await act(async () => button(container, "Remove window.png")?.click());
    expect(container.querySelector(".composer-attachment.is-image")).toBeNull();

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(textarea, "Compare these");
      textarea?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button(container, "Send")?.click());
    expect(dispatched.at(-1)?.command).toMatchObject({
      type: "thread.queue",
      text: `Compare these\n\nAttached files:\n- \`${pdf}\`\n- \`${sheet}\``,
    });
    expect(dispatched.at(-1)?.command).not.toHaveProperty("attachments");
    expect(cards()).toEqual([]);
  });

  it("shows a sent message's pictures as thumbnails and its files as cards above what the person typed", async () => {
    const { container, dispatched } = await render(
      projectionWith({
        threads: [{ ...thread, status: "idle" }],
        messages: [
          {
            messageId: "m1",
            threadId,
            role: "user",
            text: "Read this\n\nAttached files:\n- `C:\\Users\\USER\\Downloads\\report.pdf`",
            attachments: [{ name: "shot.png", mimeType: "image/png", path: "/data/a.png" }],
          },
        ] as RuntimeProjection["messages"],
      }),
      undefined,
      (command) =>
        command.type === "thread.attachment.read"
          ? { name: "shot.png", mimeType: "image/png", size: 4, dataBase64: "AAAA" }
          : undefined,
    );
    const message = container.querySelector(".chat-message-user");
    await vi.waitFor(() =>
      expect(message?.querySelector(".chat-attachment-pictures img")?.getAttribute("src")).toBe(
        "data:image/png;base64,AAAA",
      ),
    );
    expect(dispatched.map((entry) => entry.command)).toContainEqual({
      type: "thread.attachment.read",
      threadId,
      path: "/data/a.png",
    });
    expect([...(message?.querySelectorAll(".chat-attachments li") ?? [])].map((item) => item.textContent)).toEqual([
      "report.pdf",
    ]);
    expect(message?.querySelector(".chat-attachments li:last-child")?.getAttribute("title")).toBe(
      "C:\\Users\\USER\\Downloads\\report.pdf",
    );
    expect(message?.querySelector("p")?.textContent).toBe("Read this");
  });

  it("shows what # and $ attached as tags under the words, and opens a block on click", async () => {
    const text = [
      "Why did it fail",
      '<zli-context kind="mentions">\n@src/app.ts\n\nUse the review skill.\n</zli-context>',
      '<zli-context kind="terminal" label="npm test · last 80 lines">\n### Context: terminal "npm test", last 80 lines\n\n```\nFAIL b\n```\n</zli-context>',
    ].join("\n\n");
    const { container } = await render(
      projectionWith({
        threads: [{ ...thread, status: "idle" }],
        messages: [{ messageId: "m1", threadId, role: "user", text }] as RuntimeProjection["messages"],
      }),
    );
    const message = container.querySelector(".chat-message-user");
    expect(message?.querySelector("p")?.textContent).toBe("Why did it fail");
    expect([...(message?.querySelectorAll(".chat-attachments li") ?? [])].map((item) => item.textContent)).toEqual([
      "app.ts",
    ]);
    const tags = [...(message?.querySelectorAll(".chat-context-tag") ?? [])];
    expect(tags.map((tag) => tag.textContent)).toEqual(["npm test · last 80 lines", "review"]);
    expect(message?.querySelector(".chat-context-text")).toBeNull();
    await act(async () => (tags[0] as HTMLButtonElement).click());
    expect(tags[0]?.getAttribute("aria-expanded")).toBe("true");
    expect(message?.querySelector(".chat-context-text")?.textContent).toBe("```\nFAIL b\n```");
  });

  it("shows a skill in the sentence that names it, and not again as a tag", async () => {
    const text =
      'Run $review on $HOME\n\n<zli-context kind="mentions">\nUse the review skill. Use the deploy skill.\n</zli-context>';
    const { container } = await render(
      projectionWith({
        threads: [{ ...thread, status: "idle" }],
        messages: [{ messageId: "m1", threadId, role: "user", text }] as RuntimeProjection["messages"],
      }),
    );
    const message = container.querySelector(".chat-message-user");
    expect(message?.querySelector("p")?.textContent).toBe("Run review on $HOME");
    expect(message?.querySelector("p .model-mention svg")).not.toBeNull();
    expect([...(message?.querySelectorAll(".chat-context-tag") ?? [])].map((tag) => tag.textContent)).toEqual([
      "deploy",
    ]);
  });

  it("folds the steps of earlier turns into one line that opens, and keeps a running turn's steps in view", async () => {
    const { container } = await render(
      projectionWith({
        threads: [{ ...thread, status: "working" }],
        messages: [
          { messageId: "m1", threadId, role: "user", text: "Rename the helper" },
          { messageId: "m2", threadId, turnId: "t1", role: "assistant", text: "Renamed it." },
          { messageId: "m3", threadId, role: "user", text: "Now run the tests" },
          { messageId: "m4", threadId, turnId: "t2", role: "assistant", text: "They pass." },
        ] as RuntimeProjection["messages"],
        activities: [
          {
            activityId: "a1",
            threadId,
            turnId: "t1",
            kind: "file-edit",
            title: "Edit src/helper.ts",
            status: "completed",
            files: ["src/helper.ts"],
          },
          { activityId: "a2", threadId, turnId: "t2", kind: "command", title: "npm test", status: "completed" },
        ] as RuntimeProjection["activities"],
      }),
    );
    const fold = container.querySelector<HTMLButtonElement>(".turn-fold-row");
    expect(fold?.textContent).toBe("WorkedEdited helper.ts");
    expect(fold?.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelectorAll('[aria-label="Steps"]')).toHaveLength(1);
    expect(container.querySelector('[aria-label="Steps"]')?.textContent).toContain("npm test");
    await act(async () => fold?.click());
    expect(container.querySelectorAll('[aria-label="Steps"]')).toHaveLength(2);
    expect(container.querySelector(".turn-fold-body")?.textContent).toContain("helper.ts");
  });

  it("reads the agent's latest line of thought under the chat and times the turn from its start", async () => {
    const turnId = thread.activeTurnId as string;
    const { container } = await render(
      projectionWith({
        threads: [{ ...thread, status: "working" }],
        messages: [
          { messageId: "m1", threadId, turnId, role: "user", text: "Fix the cache" },
        ] as RuntimeProjection["messages"],
        activities: [
          {
            activityId: "k1",
            threadId,
            turnId,
            kind: "reasoning",
            title: "Thinking",
            status: "running",
            text: "**Plan**\n\nCheck how the fetches are tagged.",
          },
        ] as RuntimeProjection["activities"],
        turns: [
          { threadId, turnId, startedAt: new Date(Date.now() - 75_000).toISOString() },
        ] as RuntimeProjection["turns"],
      }),
    );
    const label = container.querySelector(".chat-working-label");
    expect(label?.textContent).toBe("Check how the fetches are tagged.");
    expect(label?.classList.contains("shimmer-text")).toBe(true);
    expect(container.querySelector(".chat-working-time")?.textContent).toBe("1m 15s");
    expect(container.querySelector(".thought-label")?.textContent).toBe("Thinking…");
  });

  it("says how long finished turns worked, and lists and cites the pages a turn searched", async () => {
    const url = "https://nextjs.org/docs/revalidate";
    const { container } = await render(
      projectionWith({
        threads: [{ ...thread, status: "idle" }],
        messages: [
          { messageId: "m1", threadId, role: "user", text: "Rename the helper" },
          { messageId: "m2", threadId, turnId: "t1", role: "assistant", text: "Renamed it." },
          { messageId: "m3", threadId, role: "user", text: "Why are pages stale?" },
          { messageId: "m4", threadId, turnId: "t2", role: "assistant", text: `The fetch is [not tagged](${url}).` },
        ] as RuntimeProjection["messages"],
        activities: [
          { activityId: "a1", threadId, turnId: "t1", kind: "command", title: "npm test", status: "completed" },
          {
            activityId: "a2",
            threadId,
            turnId: "t2",
            kind: "web",
            title: "Search the web",
            status: "completed",
            urls: [{ url, title: "revalidateTag" }],
          },
        ] as RuntimeProjection["activities"],
        turns: [
          { threadId, turnId: "t1", startedAt: "2026-01-01T12:00:00.000Z", completedAt: "2026-01-01T12:01:05.000Z" },
          { threadId, turnId: "t2", startedAt: "2026-01-01T12:02:00.000Z", completedAt: "2026-01-01T12:02:14.000Z" },
        ] as RuntimeProjection["turns"],
      }),
    );
    // Once the agent is done, the latest turn folds too, and each fold says how long its turn worked.
    expect([...container.querySelectorAll(".turn-fold-time")].map((node) => node.textContent)).toEqual([
      "Worked for 1m 05s",
      "Worked for 14s",
    ]);
    expect(container.querySelectorAll(".chat-reply-time")).toHaveLength(0);
    expect(container.querySelector(".chat-message-assistant:last-of-type")?.textContent).toContain("not tagged");
    expect(container.querySelector(".sources-toggle")?.textContent).toBe("Sources (1)");
    expect(container.querySelector(".chat-message-assistant .md-cite")?.textContent).toBe("1");
  });

  it("shows the answer and then the turn's changes when the agent ticked off its plan after answering", async () => {
    const step = { threadId, turnId: "t1", kind: "command", title: "gh pr create", status: "completed" };
    const { container } = await render(
      projectionWith({
        threads: [{ ...thread, status: "idle" }],
        messages: [
          { messageId: "m1", threadId, role: "user", text: "Open the PR" },
          { messageId: "m2", threadId, turnId: "t1", role: "assistant", text: "Opening it.The PR is open." },
        ] as RuntimeProjection["messages"],
        activities: [
          { ...step, activityId: "a1", textOffset: 11 },
          {
            ...step,
            activityId: "a2",
            kind: "tool",
            title: "Plan: 1 of 1 done",
            textOffset: 26,
            todos: [{ text: "Open the PR", status: "completed" }],
          },
        ] as RuntimeProjection["activities"],
        checkpoints: [
          {
            checkpointId: "00000000-0000-4000-8000-000000000701",
            threadId,
            worktreeId,
            turnId: "t1",
            startTree: "a".repeat(40),
            endTree: "b".repeat(40),
            files: [{ path: "src/app.ts", kind: "modified", additions: 1, deletions: 0 }],
            createdAt: "2026-01-01T12:01:05.000Z",
          },
        ] as unknown as RuntimeProjection["checkpoints"],
      }),
    );
    const order = [...container.querySelectorAll(".turn-fold, .chat-message-assistant, .turn-changes")];
    expect(order.map((node) => node.classList[0])).toEqual(["turn-fold", "chat-message", "turn-changes"]);
    expect(order[1]?.textContent).toContain("The PR is open.");
    expect(order[0]?.getAttribute("class")).not.toContain("is-open");
    expect(button(container, "Copy reply")).toBeDefined();
  });

  it("copies a finished reply, and offers no copy while the reply is still being written", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const messages = [
      { messageId: "m1", threadId, role: "user", text: "Explain the route" },
      { messageId: "m2", threadId, turnId: "t1", role: "assistant", text: "It answers **ok**." },
    ] as RuntimeProjection["messages"];
    const done = await render(projectionWith({ threads: [{ ...thread, status: "idle" }], messages }));
    await act(async () => done.container.querySelector<HTMLButtonElement>('[aria-label="Copy reply"]')?.click());
    expect(writeText).toHaveBeenCalledWith("It answers **ok**.");
    await act(async () => done.container.querySelector<HTMLButtonElement>('[aria-label="Copy message"]')?.click());
    expect(writeText).toHaveBeenLastCalledWith("Explain the route");

    const live = await render(projectionWith({ threads: [{ ...thread, status: "working" }], messages }));
    expect(live.container.querySelector('[aria-label="Copy reply"]')).toBeNull();
  });

  it("lists the sent messages on a rail once the chat is long, and opens web links in the browser", async () => {
    const openExternal = vi.fn(async () => undefined);
    const { container } = await render(
      projectionWith({
        threads: [{ ...thread, status: "idle" }],
        messages: [
          { messageId: "m1", threadId, role: "user", text: "First question" },
          { messageId: "m2", threadId, turnId: "t1", role: "assistant", text: "See https://example.com/docs." },
          { messageId: "m3", threadId, role: "user", text: "Second question\nwith detail" },
          { messageId: "m4", threadId, turnId: "t2", role: "assistant", text: "| A | B |\n| - | - |\n| 1 | 2 |" },
          { messageId: "m5", threadId, role: "user", text: "Third question" },
        ] as RuntimeProjection["messages"],
      }),
      undefined,
      undefined,
      false,
      { app: { openExternal } } as unknown as Partial<ZliBridge>,
    );
    expect([...container.querySelectorAll(".turn-rail-tick")].map((item) => item.getAttribute("aria-label"))).toEqual([
      "First question",
      "Second question",
      "Third question",
    ]);
    expect(container.querySelector(".md-table td")?.textContent).toBe("1");
    const link = container.querySelector<HTMLButtonElement>("button.md-link");
    expect(link?.textContent).toBe("https://example.com/docs");
    await act(async () => link?.click());
    expect(openExternal).toHaveBeenCalledWith("https://example.com/docs");
  });

  it("queues messages while the agent works and can send one now or remove it", async () => {
    const { container, dispatched } = await render(
      projectionWith({
        threads: [{ ...thread, status: "working" }],
        queuedMessages: [
          { queueId: "q1", threadId, text: "Then update the docs\nwith examples" },
          { queueId: "q2", threadId, text: "Also bump the version" },
        ] as RuntimeProjection["queuedMessages"],
      }),
    );
    const queue = container.querySelector('[aria-label="Queued messages"]');
    expect(queue?.textContent).toContain("2 queued messages");
    expect([...(queue?.querySelectorAll(".chat-queue-text") ?? [])].map((item) => item.textContent)).toEqual([
      "Then update the docs",
      "Also bump the version",
    ]);
    // While the agent works, Stop stands alone until there is something to send.
    expect(button(container, "Steer")).toBeUndefined();
    await typeDraft(container, "And the changelog");
    // Steer is the default: the message stops the turn and goes next.
    expect(button(container, "Steer")).toBeDefined();
    await act(async () => button(container, "Steer")?.click());
    expect(dispatched.at(-1)?.command).toMatchObject({ type: "thread.queue", text: "And the changelog", steer: true });
    await act(async () => button(container, "Send now: Also bump the version")?.click());
    expect(dispatched.at(-1)?.command).toEqual({ type: "thread.steer", threadId, queueId: "q2" });
    await act(async () => button(container, "Remove from queue: Then update the docs")?.click());
    expect(dispatched.at(-1)?.command).toEqual({ type: "thread.queue.remove", threadId, queueId: "q1" });
  });

  it("sends one message the other way with Ctrl+Enter", async () => {
    const { container, dispatched } = await render(projectionWith({ threads: [{ ...thread, status: "working" }] }));
    await typeDraft(container, "And the changelog");
    const textarea = container.querySelector<HTMLTextAreaElement>("textarea");
    await act(async () => {
      textarea?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
    });
    const sent = dispatched.at(-1)?.command;
    expect(sent).toMatchObject({ type: "thread.queue", text: "And the changelog" });
    expect(sent).not.toHaveProperty("steer");
  });

  it("switches what Enter does for the running turn with the Steer / Queue switch", async () => {
    const { container, dispatched } = await render(projectionWith({ threads: [{ ...thread, status: "working" }] }));
    const modes = container.querySelector('[role="radiogroup"][aria-label="What Enter does while the turn runs"]');
    const radios = [...(modes?.querySelectorAll<HTMLInputElement>('input[type="radio"]') ?? [])];
    expect(radios.map((radio) => radio.checked)).toEqual([true, false]);
    await act(async () => radios[1]?.click());
    await typeDraft(container, "And the changelog");
    expect(button(container, "Steer")).toBeUndefined();
    await act(async () => button(container, "Queue message")?.click());
    const queued = dispatched.at(-1)?.command;
    expect(queued).toMatchObject({ type: "thread.queue", text: "And the changelog" });
    expect(queued).not.toHaveProperty("steer");
    // Ctrl+Enter still goes the other way: in Queue mode it steers.
    await typeDraft(container, "Use the new name");
    const textarea = container.querySelector<HTMLTextAreaElement>("textarea");
    await act(async () => {
      textarea?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
    });
    expect(dispatched.at(-1)?.command).toMatchObject({ type: "thread.queue", text: "Use the new name", steer: true });
  });

  it("queues instead of steering when Settings say so", async () => {
    updateAppSettings((current) => ({ ...current, busySend: "queue" }));
    onTestFinished(() => {
      updateAppSettings((current) => ({ ...current, busySend: "steer" }));
    });
    const { container, dispatched } = await render(projectionWith({ threads: [{ ...thread, status: "working" }] }));
    await typeDraft(container, "And the changelog");
    expect(button(container, "Steer")).toBeUndefined();
    await act(async () => button(container, "Queue message")?.click());
    const sent = dispatched.at(-1)?.command;
    expect(sent).toMatchObject({ type: "thread.queue", text: "And the changelog" });
    expect(sent).not.toHaveProperty("steer");
  });

  it("keeps an interrupted turn's steps above a steered message and leaves the final reply visible", async () => {
    const id = thread.threadId;
    const messages = [
      {
        messageId: "m1",
        threadId: id,
        role: "user" as const,
        text: "yes please apply and test it to ensure all good",
        createdAt: "2026-01-01T12:00:00.000Z",
      },
      {
        messageId: "m2",
        threadId: id,
        role: "user" as const,
        text: "is it done ?",
        steered: true as const,
        createdAt: "2026-01-01T12:02:00.000Z",
      },
    ];
    const firstActivity = {
      activityId: "a1",
      threadId: id,
      turnId: "turn-1",
      kind: "file-edit" as const,
      title: "Edit TrayController.ts",
      files: ["apps/desktop/src/tray/TrayController.ts"],
      status: "completed" as const,
      startedAt: "2026-01-01T12:00:10.000Z",
      completedAt: "2026-01-01T12:01:55.000Z",
    };
    const secondActivity = {
      activityId: "a2",
      threadId: id,
      turnId: "turn-2",
      kind: "command" as const,
      title: "pnpm test",
      command: "pnpm test",
      status: "running" as const,
      startedAt: "2026-01-01T12:02:05.000Z",
    };
    const firstTurn = {
      threadId: id,
      turnId: "turn-1",
      startedAt: "2026-01-01T12:00:01.000Z",
      completedAt: "2026-01-01T12:01:58.000Z",
      status: "completed" as const,
    };
    const secondTurn = {
      threadId: id,
      turnId: "turn-2",
      startedAt: "2026-01-01T12:02:01.000Z",
    };
    const during = await render(
      projectionWith({
        threads: [{ ...thread, status: "working" }],
        messages,
        activities: [firstActivity, secondActivity],
        turns: [firstTurn, secondTurn],
      }),
    );
    const duringOrder = [...during.container.querySelectorAll(".chat-message-user, .turn-fold, .chat-work")].map(
      (node) =>
        node.classList.contains("chat-message-user")
          ? `user:${node.textContent?.trim()}`
          : node.classList.contains("turn-fold")
            ? `fold:${node.querySelector(".turn-fold-summary")?.textContent?.trim()}`
            : `work:${node.querySelector(".step-title")?.textContent?.trim()}`,
    );
    expect(during.container.querySelector(".run-card")).toBeNull();
    expect(duringOrder).toEqual([
      "user:yes please apply and test it to ensure all good",
      "fold:Edited TrayController.ts",
      "user:Steered mid-turnis it done ?",
      "work:pnpm test",
    ]);

    const done = await render(
      projectionWith({
        threads: [{ ...thread, status: "idle" }],
        messages: [
          ...messages,
          {
            messageId: "m3",
            threadId: id,
            turnId: "turn-2",
            role: "assistant" as const,
            text: "Yes, tests pass and everything is verified.",
            createdAt: "2026-01-01T12:03:00.000Z",
          },
        ],
        activities: [
          firstActivity,
          { ...secondActivity, status: "completed" as const, completedAt: "2026-01-01T12:02:55.000Z" },
        ],
        turns: [firstTurn, { ...secondTurn, completedAt: "2026-01-01T12:03:00.000Z", status: "completed" as const }],
      }),
    );
    const doneOrder = [
      ...done.container.querySelectorAll(".chat-message-user, .turn-fold, .chat-message-assistant"),
    ].map((node) =>
      node.classList.contains("chat-message-user")
        ? `user:${node.textContent?.trim()}`
        : node.classList.contains("turn-fold")
          ? `fold:${node.querySelector(".turn-fold-time")?.textContent?.trim()}:${node.querySelector(".turn-fold-summary")?.textContent?.trim()}`
          : `assistant:${node.textContent?.trim()}`,
    );
    expect(doneOrder).toEqual([
      "user:yes please apply and test it to ensure all good",
      "fold:Worked for 1m 57s:Edited TrayController.ts",
      "user:Steered mid-turnis it done ?",
      "fold:Worked for 59s:Ran 1 command",
      "assistant:Yes, tests pass and everything is verified.",
    ]);
  });

  it("shows a message sent while the agent starts in the conversation, not in a queue", async () => {
    const { container } = await render(
      projectionWith({
        threads: [{ ...thread, status: "starting" }],
        queuedMessages: [
          { queueId: "q1", threadId, text: "Add a health check" },
        ] as RuntimeProjection["queuedMessages"],
      }),
    );
    expect(container.querySelector('[aria-label="Queued messages"]')).toBeNull();
    expect(container.querySelector(".chat-message-user")?.textContent).toContain("Add a health check");
    // The start-up reads as the turn itself: the person sees their message and the agent working on it.
    expect(container.querySelector(".chat-working-label")?.textContent).toBe("Working");
    expect(container.querySelector(".chat-start")).toBeNull();
  });

  it("keeps the queue behind the agent's request, one card above the box at a time", async () => {
    const { container } = await render(
      projectionWith({
        requests: [
          { requestId: "r1", threadId, kind: "approval", payload: {} },
        ] as unknown as RuntimeProjection["requests"],
        queuedMessages: [{ queueId: "q1", threadId, text: "next" }] as RuntimeProjection["queuedMessages"],
      }),
    );
    expect(container.querySelectorAll(".chat-slot-item")).toHaveLength(1);
    expect(container.querySelector(".chat-request")).not.toBeNull();
    expect(container.querySelector('[aria-label="Queued messages"]')).toBeNull();
  });

  it("switches permission mode for the next message when the provider allows it", async () => {
    const { container, dispatched } = await render(
      projectionWith({ threads: [{ ...thread, status: "idle", capabilities: { permissionSwitch: "in-session" } }] }),
    );
    expect(container.querySelector(".composer-badge")).toBeNull();
    const trigger = button(container, "Permissions: Edit files");
    expect(trigger?.getAttribute("aria-expanded")).toBe("false");
    await act(async () => trigger?.click());
    expect(trigger?.getAttribute("aria-expanded")).toBe("true");
    const options = [...document.querySelectorAll<HTMLButtonElement>('[role="listbox"] [role="option"]')];
    expect(options.map((option) => option.querySelector(".picker-option-label")?.textContent)).toEqual([
      "Read only",
      "Edit files",
      "Full access",
    ]);
    expect(options[1]?.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(options[1]);
    await act(async () => options[2]?.click());
    expect(document.querySelector('[role="listbox"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(trigger?.getAttribute("aria-label")).toBe("Permissions: Full access");
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message Droid"]');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(textarea, "go ahead");
      textarea?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button(container, "Send")?.click());
    expect(dispatched.at(-1)?.command).toEqual({
      type: "thread.queue",
      queueId: expect.any(String),
      threadId,
      text: "go ahead",
      permissionMode: "full-access",
    });
  });

  it("picks a model from a menu that shows each maker's logo", async () => {
    const { container, dispatched } = await render(
      projectionWith({
        threads: [{ ...thread, status: "idle" }],
        providers: [
          {
            provider: "droid",
            displayName: "Droid",
            status: "found",
            path: "droid",
            models: [
              { id: "claude-sonnet-4-5", label: "Sonnet 4.5" },
              { id: "gpt-5.1-codex", label: "GPT-5.1 Codex" },
              { id: "glm-4.6", label: "GLM-4.6" },
              { id: "house-model", label: "House model" },
            ],
          },
        ],
      }),
    );
    const trigger = button(container, "Model: Auto");
    await act(async () => trigger?.click());
    const options = [...document.querySelectorAll<HTMLButtonElement>('[role="listbox"] [role="option"]')];
    expect(options.map((option) => option.querySelector(".provider-mark")?.getAttribute("class") ?? "generic")).toEqual(
      [
        "provider-mark provider-mark-droid",
        "provider-mark provider-mark-claude-code",
        "provider-mark provider-mark-openai",
        "provider-mark provider-mark-zai",
        // A model whose name does not say who made it wears the agent's own logo.
        "provider-mark provider-mark-droid",
      ],
    );
    await act(async () => {
      document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    expect(document.activeElement).toBe(options[1]);
    await act(async () => {
      document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.querySelector('[role="listbox"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    await act(async () => trigger?.click());
    await act(async () =>
      [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')]
        .find((option) => option.textContent === "GPT-5.1 Codex")
        ?.click(),
    );
    // The picker shows the agent's logo and the model's name; the maker's logo stays in the menu.
    const picked = button(container, "Model: GPT-5.1 Codex");
    expect(picked?.querySelector(".provider-mark-droid")).not.toBeNull();
    expect(picked?.textContent?.trim()).toBe("GPT-5.1 Codex");
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message Droid"]');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(textarea, "hi");
      textarea?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button(container, "Send")?.click());
    expect(dispatched.at(-1)?.command).toMatchObject({ type: "thread.queue", text: "hi", model: "gpt-5.1-codex" });
  });
  it("keeps the effort the last message used when the chat opens again, instead of going back to the default", async () => {
    const idle = {
      ...thread,
      status: "idle",
      capabilities: { reasoningEfforts: ["low", "medium", "high"] },
    } as ThreadProjection;
    const shown = async (projection: RuntimeProjection) => {
      const { container } = await render(projection);
      const label = container.querySelector(".composer-model")?.getAttribute("aria-label");
      return label?.slice(label.indexOf("Reasoning: "));
    };
    // Sent: the thread holds the level.
    expect(await shown(projectionWith({ threads: [{ ...idle, reasoningEffort: "high" }] }))).toBe("Reasoning: High");
    // Still waiting in the queue, before the thread records it.
    expect(
      await shown(
        projectionWith({
          threads: [idle],
          queuedMessages: [{ queueId: "q1", threadId: idle.threadId, text: "first", reasoningEffort: "low" }],
        }),
      ),
    ).toBe("Reasoning: Low");
    // Nothing sent yet: a new chat starts on Medium.
    expect(await shown(projectionWith({ threads: [idle] }))).toBe("Reasoning: Medium");
  });

  it("shows a Claude tool request in plain words and can allow the tool for the chat", async () => {
    const { container, dispatched } = await render(
      projectionWith({
        threads: [{ ...thread, provider: "claude-code" }],
        requests: [
          {
            requestId: "r2",
            threadId,
            kind: "approval",
            payload: { toolName: "Bash", input: { command: "pnpm test", description: "Run the tests" } },
          },
          { requestId: "r3", threadId, kind: "approval", payload: { toolName: "Write", input: {} } },
        ] as unknown as RuntimeProjection["requests"],
      }),
    );
    const card = container.querySelector('[aria-label="Approval request"]');
    expect(card?.querySelector(".chat-request-title")?.textContent).toContain("wants to run a command");
    expect(card?.textContent).toContain("pnpm test");
    expect(card?.querySelector(".chat-request-count")?.textContent).toBe("1 of 2");
    // The card pages through every open request, and comes back to the first. The others stay mounted but
    // hidden, so what was typed into one is still there when it comes back.
    const shown = () => [...container.querySelectorAll("section.chat-request")].find((el) => !el.closest("[hidden]"));
    await act(async () => button(container, "Next request")?.click());
    expect(shown()?.querySelector(".chat-request-count")?.textContent).toBe("2 of 2");
    expect(shown()?.querySelector(".chat-request-title")?.textContent).toContain("wants to use Write");
    expect(container.querySelectorAll("section.chat-request")).toHaveLength(2);
    await act(async () => button(container, "Previous request")?.click());
    expect(shown()?.querySelector(".chat-request-title")?.textContent).toContain("wants to run a command");
    // "For this chat" sits in the menu beside Approve.
    await act(async () => button(container, "More ways to approve")?.click());
    await act(async () => button(document.body, "Allow Bash for this chat")?.click());
    expect(dispatched.at(-1)?.command).toEqual({
      type: "thread.respond",
      threadId,
      requestId: "r2",
      decision: { approved: true, scope: "session" },
    });
  });

  it("answers structured questions with option picks and typed text", async () => {
    const { container, dispatched } = await render(
      projectionWith({
        threads: [{ ...thread, provider: "codex" }],
        requests: [
          {
            requestId: "r4",
            threadId,
            kind: "user-input",
            payload: {
              questions: [
                {
                  id: "db",
                  header: "Database",
                  question: "Which database?",
                  options: [{ label: "Postgres", description: "Recommended" }, { label: "SQLite" }],
                },
                { id: "name", header: "Name", question: "Project name?" },
              ],
            },
          },
        ] as unknown as RuntimeProjection["requests"],
      }),
    );
    // One question at a time: picking a choice moves on to the next by itself.
    expect(container.textContent).toContain("Database · 1 of 2");
    expect(container.querySelector('input[aria-label="Project name?"]')).toBeNull();
    expect(button(container, "Next")?.disabled).toBe(true);
    await act(async () => {
      const radio = [...container.querySelectorAll<HTMLInputElement>('input[type="radio"]')][0];
      radio?.click();
    });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 200)));
    expect(container.textContent).toContain("Name · 2 of 2");
    const send = () => button(container, "Send answers");
    expect(send()?.disabled).toBe(true);
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Project name?"]');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, "atlas");
      input?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(send()?.disabled).toBe(false);
    await act(async () => send()?.click());
    expect(dispatched.at(-1)?.command).toEqual({
      type: "thread.user-input",
      threadId,
      requestId: "r4",
      answers: { db: "Postgres", name: "atlas" },
    });
  });
});

describe("ChatView focus", () => {
  const nextFrame = () => act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));

  it("puts the cursor in the message box when its tile becomes active", async () => {
    const { container } = await render(projectionWith(), vi.fn(), () => undefined, true);
    await nextFrame();
    expect(document.activeElement).toBe(container.querySelector('textarea[aria-label="Message Droid"]'));
  });

  it("puts the cursor after unsent text when the chat opens again", async () => {
    writeDraft(threadId, "hello");
    onTestFinished(() => writeDraft(threadId, ""));
    const { container } = await render(projectionWith(), vi.fn(), () => undefined, true);
    await nextFrame();
    const box = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message Droid"]');
    expect(box?.value).toBe("hello");
    expect([box?.selectionStart, box?.selectionEnd]).toEqual([5, 5]);
  });

  it("leaves the cursor in another field of the tile that the click focused", async () => {
    const tile = document.createElement("section");
    tile.className = "agent-tile";
    const search = document.createElement("input");
    tile.append(search);
    document.body.append(tile);
    search.focus();
    const { container } = await render(projectionWith(), vi.fn(), () => undefined, true);
    tile.append(container);
    await nextFrame();
    expect(document.activeElement).toBe(search);
  });
});

describe("ChatView context meter", () => {
  it("shows how full the context is in the row under the message box", async () => {
    const { container } = await render(
      projectionWith({
        threads: [{ ...thread, status: "idle" }],
        usage: [
          {
            usageId: `${threadId}:t1`,
            threadId: thread.threadId,
            turnId: "t1",
            provider: "droid",
            usage: { contextTokens: 170_000, contextWindow: 200_000 },
          },
        ],
      }),
    );
    const meter = container.querySelector(".composer-below .composer-context");
    expect(meter?.getAttribute("aria-label")).toBe("Context: 85% used");
    expect(meter?.textContent).toBe("85%");
    expect(meter?.classList.contains("is-warn")).toBe(true);
  });

  it("pins the agent's plan over the message box and keeps it out of the steps", async () => {
    const turnId = thread.activeTurnId as string;
    const working = { ...thread, status: "working" } as ThreadProjection;
    const { container } = await render(
      projectionWith({
        threads: [working],
        messages: [
          { messageId: "m1", threadId, turnId, role: "user", text: "Fix it" },
        ] as RuntimeProjection["messages"],
        activities: [
          {
            activityId: "plan",
            threadId,
            turnId,
            kind: "tool",
            title: "Plan: 1 of 2 done",
            status: "completed",
            todos: [
              { text: "Read the code", status: "completed" },
              { text: "Fix the bug", status: "in_progress" },
            ],
          },
        ] as RuntimeProjection["activities"],
      }),
    );
    const plan = container.querySelector(".work-card");
    expect(plan?.querySelector(".work-card-count")?.textContent).toBe("1 of 2");
    expect([...(plan?.querySelectorAll(".plan-step") ?? [])].map((step) => step.className)).toEqual([
      "plan-step is-completed",
      "plan-step is-in_progress",
    ]);
    expect(container.querySelector(".chat-log")?.textContent).not.toContain("Plan: 1 of 2 done");
  });

  it("offers Continue for a chat cut off mid-task, and sends it on", async () => {
    const turnId = thread.activeTurnId as string;
    const stopped = { ...thread, status: "stopped", providerSessionId: "conv-1" } as ThreadProjection;
    const { container, dispatched } = await render(
      projectionWith({
        threads: [stopped],
        messages: [
          { messageId: "m1", threadId, turnId, role: "user", text: "Build the page" },
        ] as RuntimeProjection["messages"],
      }),
    );
    const resume = button(container, "Continue");
    expect(resume).toBeDefined();
    await act(async () => resume?.click());
    expect(dispatched.at(-1)?.command).toMatchObject({ type: "thread.queue", text: "Continue where you left off." });
  });

  it("sends Continue once when it is clicked twice before the chat catches up", async () => {
    const turnId = thread.activeTurnId as string;
    const failed = {
      ...thread,
      status: "failed",
      providerSessionId: "conv-1",
      errorMessage: "Connection lost",
    } as ThreadProjection;
    const { container, dispatched } = await render(
      projectionWith({
        threads: [failed],
        messages: [
          { messageId: "m1", threadId, turnId, role: "user", text: "Build the page" },
        ] as RuntimeProjection["messages"],
      }),
    );
    await act(async () => button(container, "Continue")?.click());
    await act(async () => button(container, "Continue")?.click());
    const resends = dispatched.filter(
      (request) => request.command.type === "thread.queue" && request.command.text === "Continue where you left off.",
    );
    expect(resends).toHaveLength(1);
  });

  it("offers Edit on older messages too once the chat is idle", async () => {
    const turnId = thread.activeTurnId as string;
    const idle = { ...thread, status: "idle" } as ThreadProjection;
    const { container } = await render(
      projectionWith({
        threads: [idle],
        messages: [
          { messageId: "m1", threadId, turnId: "t-old", role: "user", text: "Make it red" },
          { messageId: "m2", threadId, turnId: "t-old", role: "assistant", text: "Red now." },
          { messageId: "m3", threadId, turnId, role: "user", text: "Make it blue" },
          { messageId: "m4", threadId, turnId, role: "assistant", text: "Done." },
        ] as RuntimeProjection["messages"],
      }),
    );
    const edits = [...container.querySelectorAll('button[aria-label="Edit message"]')];
    expect(edits.map((edit) => edit.closest("article")?.textContent ?? "")).toEqual([
      expect.stringContaining("Make it red"),
      expect.stringContaining("Make it blue"),
    ]);
  });

  it("offers no Edit while the agent is working", async () => {
    const turnId = thread.activeTurnId as string;
    const { container } = await render(
      projectionWith({
        messages: [
          { messageId: "m1", threadId, turnId: "t-old", role: "user", text: "Make it red" },
          { messageId: "m2", threadId, turnId: "t-old", role: "assistant", text: "Red now." },
          { messageId: "m3", threadId, turnId, role: "user", text: "Make it blue" },
        ] as RuntimeProjection["messages"],
      }),
    );
    expect(container.querySelector('button[aria-label="Edit message"]')).toBeNull();
  });

  it("sends an edit of an older message as a replacement and dims the turns it replaced", async () => {
    localStorage.clear();
    const turnId = thread.activeTurnId as string;
    const idle = { ...thread, status: "idle" } as ThreadProjection;
    const { container, dispatched } = await render(
      projectionWith({
        threads: [idle],
        messages: [
          { messageId: "m1", threadId, turnId: "t-old", role: "user", text: "Make it red\nand round" },
          { messageId: "m2", threadId, turnId: "t-old", role: "assistant", text: "Red now." },
          { messageId: "m3", threadId, turnId, role: "user", text: "Make it blue" },
          { messageId: "m4", threadId, turnId, role: "assistant", text: "Done." },
        ] as RuntimeProjection["messages"],
      }),
    );
    await act(async () => button(container, "Edit message")?.click());
    await act(async () => new Promise((resolve) => requestAnimationFrame(() => resolve(undefined))));
    expect(container.querySelector(".chat-note.is-editing")?.textContent).toContain("Editing an earlier message");
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message Droid"]');
    expect(textarea?.value).toBe("Make it red\nand round");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(textarea, "Make it green");
      textarea?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button(container, "Send")?.click());
    expect(dispatched.at(-1)?.command).toMatchObject({
      type: "thread.queue",
      text: "Make it green",
      context: "Replace my earlier message 'Make it red…' with this and redo from there; ignore what came after.",
    });
    const dimmed = [...container.querySelectorAll(".chat-replaced")];
    expect(dimmed).toHaveLength(4);
    expect(container.querySelectorAll(".chat-replaced-label")).toHaveLength(1);
    expect(dimmed[0]?.textContent).toContain("Replaced by your edit");
    expect(container.querySelector(".chat-replaced button[aria-label='Edit message']")).toBeNull();
  });

  it("regenerates the last finished reply by sending the original message again, once", async () => {
    const turnId = thread.activeTurnId as string;
    const idle = { ...thread, status: "idle" } as ThreadProjection;
    const { container, dispatched } = await render(
      projectionWith({
        threads: [idle],
        messages: [
          { messageId: "m1", threadId, turnId, role: "user", text: "Make it blue" },
          { messageId: "m2", threadId, turnId, role: "assistant", text: "Done." },
        ] as RuntimeProjection["messages"],
      }),
    );
    await act(async () => button(container, "Regenerate")?.click());
    await act(async () => button(container, "Regenerate")?.click());
    const resends = dispatched.filter(
      (request) => request.command.type === "thread.queue" && request.command.text === "Make it blue",
    );
    expect(resends).toHaveLength(1);
    expect(button(container, "Regenerate")).toBeUndefined();
  });

  it("offers Regenerate next to Continue on a cut-off reply", async () => {
    const turnId = thread.activeTurnId as string;
    const failed = {
      ...thread,
      status: "failed",
      providerSessionId: "conv-1",
      errorMessage: "Connection lost",
    } as ThreadProjection;
    const { container, dispatched } = await render(
      projectionWith({
        threads: [failed],
        messages: [
          { messageId: "m1", threadId, turnId, role: "user", text: "Build the page" },
          { messageId: "m2", threadId, turnId, role: "assistant", text: "Starting on" },
        ] as RuntimeProjection["messages"],
      }),
    );
    expect(button(container, "Continue")).toBeDefined();
    expect(container.querySelectorAll(".chat-continue button")).toHaveLength(2);
    await act(async () => button(container, "Regenerate")?.click());
    expect(dispatched.at(-1)?.command).toMatchObject({ type: "thread.queue", text: "Build the page" });
    expect(button(container, "Continue")).toBeUndefined();
  });

  it("puts a reply's suggested next steps right under it, not above the message box", async () => {
    const turnId = thread.activeTurnId as string;
    const idle = { ...thread, status: "idle" } as ThreadProjection;
    const { container } = await render(
      projectionWith({
        threads: [idle],
        messages: [
          { messageId: "m1", threadId, turnId, role: "user", text: "Fix the login" },
          {
            messageId: "m2",
            threadId,
            turnId,
            role: "assistant",
            text: "Fixed it.\n\nNext steps:\n- Add a test for the expired token",
          },
        ] as RuntimeProjection["messages"],
      }),
    );
    const steps = container.querySelector('[aria-label="Suggested next steps"]');
    expect(steps?.textContent).toContain("Add a test for the expired token");
    expect(steps?.closest(".chat-log")).not.toBeNull();
    expect(container.querySelector(".chat-dock [aria-label='Suggested next steps']")).toBeNull();
  });

  it("lets the person edit their last message once the reply is in", async () => {
    const turnId = thread.activeTurnId as string;
    const idle = { ...thread, status: "idle" } as ThreadProjection;
    const { container } = await render(
      projectionWith({
        threads: [idle],
        messages: [
          { messageId: "m1", threadId, turnId, role: "user", text: "Make it blue" },
          { messageId: "m2", threadId, turnId, role: "assistant", text: "Done." },
        ] as RuntimeProjection["messages"],
      }),
    );
    expect(button(container, "Continue")).toBeUndefined();
    await act(async () => button(container, "Edit message")?.click());
    await act(async () => new Promise((resolve) => requestAnimationFrame(() => resolve(undefined))));
    const box = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message Droid"]');
    expect(box?.value).toBe("Make it blue");
    expect(container.querySelector(".chat-note.is-editing")?.textContent).toContain("Editing your last message");
  });
});

describe("ChatView compacting", () => {
  const idle = { ...thread, status: "idle", activeTurnId: undefined } as ThreadProjection;
  const native = { ...idle, provider: "claude-code", capabilities: { compaction: "native" } } as ThreadProjection;
  const providers = [
    { provider: "droid", displayName: "Droid", status: "found", path: "droid" },
    { provider: "claude-code", displayName: "Claude Code", status: "found", path: "claude" },
  ] as RuntimeProjection["providers"];
  const fullContext = [
    {
      usageId: `${threadId}:t1`,
      threadId,
      turnId: "t1",
      provider: "claude-code",
      recordedAt: "2026-11-21T10:01:00.000Z",
      usage: { contextTokens: 180_000, contextWindow: 200_000 },
    },
  ] as NonNullable<RuntimeProjection["usage"]>;
  const said = [
    { messageId: "m1", threadId, role: "user", text: "Fix the login" },
    { messageId: "m2", threadId, turnId: "t1", role: "assistant", text: "Fixed." },
  ] as NonNullable<RuntimeProjection["messages"]>;

  it("compacts by itself once a turn leaves the context nearly full, with the agent's own /compact", async () => {
    const { dispatched } = await render(
      projectionWith({ threads: [native], providers, messages: said, usage: fullContext }),
    );
    expect(dispatched.filter((entry) => entry.command.type === "thread.queue").map((entry) => entry.command)).toEqual([
      { type: "thread.queue", queueId: expect.any(String), threadId, text: "/compact" },
    ]);
  });

  it("asks an agent that takes a focus to keep the work in hand when it compacts by itself", async () => {
    const focused = {
      ...native,
      capabilities: { compaction: "native", compactionInstructions: true },
    } as ThreadProjection;
    const { dispatched } = await render(
      projectionWith({ threads: [focused], providers, messages: said, usage: fullContext }),
    );
    expect(dispatched.filter((entry) => entry.command.type === "thread.queue").map((entry) => entry.command)).toEqual([
      {
        type: "thread.queue",
        queueId: expect.any(String),
        threadId,
        text: "/compact Keep the current task, decisions made, files changed and open questions.",
      },
    ]);
  });

  it("refuses a typed /compact while a turn runs, with a plain note", async () => {
    const { container, dispatched } = await render(
      projectionWith({ threads: [{ ...native, status: "working" }], providers, messages: said }),
    );
    const textarea = container.querySelector<HTMLTextAreaElement>("textarea");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(textarea, "/compact keep the API decisions");
      textarea?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      textarea?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(dispatched.filter((entry) => entry.command.type === "thread.queue")).toEqual([]);
    expect(container.querySelector(".chat-note.is-error")?.textContent).toContain(
      "Wait for the current turn to finish before compacting.",
    );
  });

  it("keeps a native compaction's reply out of the chat and says when there was nothing to compact", async () => {
    const { container } = await render(
      projectionWith({
        threads: [native],
        providers,
        messages: [
          ...said,
          { messageId: "m3", threadId, role: "user", text: "/compact" },
          { messageId: "m4", threadId, turnId: "t2", role: "assistant", text: "Nothing to compact." },
        ] as RuntimeProjection["messages"],
      }),
    );
    expect(container.querySelector(".chat-compaction")?.textContent).toBe("Nothing to compact");
    // The divider has no full stop; the agent's own reply does, and it stays out of the chat.
    expect(container.textContent).not.toContain("Nothing to compact.");
  });

  it("says there was nothing to compact when the session was new and no turn ran", async () => {
    const { container } = await render(
      projectionWith({
        threads: [native],
        providers,
        messages: [
          { messageId: "m1", threadId, role: "user", text: "Go", createdAt: "2026-11-21T10:00:00.000Z" },
          { messageId: "m2", threadId, role: "user", text: "/compact", createdAt: "2026-11-21T10:05:00.000Z" },
          { messageId: "m3", threadId, role: "assistant", text: "Nothing to compact." },
        ] as RuntimeProjection["messages"],
        turns: [
          { threadId, turnId: "t1", startedAt: "2026-11-21T10:00:01.000Z", status: "completed" },
        ] as RuntimeProjection["turns"],
      }),
    );
    expect(container.querySelector(".chat-compaction")?.textContent).toBe("Nothing to compact");
  });

  it("warns as the context runs low and offers to compact before the agent does it by itself", async () => {
    const lowContext = [
      { ...fullContext[0], usage: { contextTokens: 164_000, contextWindow: 200_000 } },
    ] as NonNullable<RuntimeProjection["usage"]>;
    const { container, dispatched } = await render(
      projectionWith({ threads: [native], providers, messages: said, usage: lowContext }),
    );
    const note = container.querySelector(".chat-note.is-limit");
    expect(note?.textContent).toContain("Context is 82% full. It compacts by itself at 85% after a turn ends.");
    expect(dispatched.filter((entry) => entry.command.type === "thread.queue")).toEqual([]);
    await act(async () => button(container, "Compact now")?.click());
    expect(
      dispatched.filter((entry) => entry.command.type === "thread.queue").map((entry) => entry.command.text),
    ).toEqual(["/compact"]);
  });

  describe("coming back to a long chat", () => {
    const at = (cacheExpiresAt: number, contextTokens = 240_000) =>
      [
        {
          ...fullContext[0],
          usage: { contextTokens, contextWindow: 1_000_000, promptCacheExpiresAt: cacheExpiresAt },
        },
      ] as NonNullable<RuntimeProjection["usage"]>;
    const type = async (container: HTMLElement, text: string) => {
      const textarea = container.querySelector<HTMLTextAreaElement>("textarea");
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(textarea, text);
        textarea?.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => button(container, "Send")?.click());
    };
    const sent = (dispatched: Awaited<ReturnType<typeof render>>["dispatched"]) =>
      dispatched.filter((entry) => entry.command.type === "thread.queue").map((entry) => entry.command);
    const chip = (container: HTMLElement) => container.querySelector<HTMLButtonElement>(".composer-compact");
    const open = (usage: NonNullable<RuntimeProjection["usage"]>) =>
      render(projectionWith({ threads: [native], providers, messages: said, usage }));

    it("compacts before the message once the cache has expired, and carries the person's words over", async () => {
      const { container, dispatched } = await open(at(Date.now() - 1_000));
      expect(chip(container)?.textContent).toBe("Compact240k");
      expect(sent(dispatched)).toEqual([]);
      await type(container, "Now the signup page");
      expect(sent(dispatched).map((command) => command.text)).toEqual(["/compact", "Now the signup page"]);
      expect(String(sent(dispatched)[1]?.context)).toContain("> Fix the login");
    });

    it("does the same for a chat ZLI has not resumed since it restarted, but not one that cannot resume", async () => {
      const stopped = { ...native, status: "stopped" } as ThreadProjection;
      const usage = at(Date.now() - 1_000);
      const resumable = await render(
        projectionWith({ threads: [{ ...stopped, providerSessionId: "s1" }], providers, messages: said, usage }),
      );
      await type(resumable.container, "Now the signup page");
      expect(sent(resumable.dispatched).map((command) => command.text)).toEqual(["/compact", "Now the signup page"]);
      document.body.replaceChildren();
      const ended = await render(projectionWith({ threads: [stopped], providers, messages: said, usage }));
      expect(chip(ended.container)).toBeNull();
    });

    it("sends as is when the person keeps the full history", async () => {
      const { container, dispatched } = await open(at(Date.now() - 1_000));
      await act(async () => chip(container)?.click());
      expect(chip(container)?.textContent).toBe("Keep240k");
      await type(container, "Now the signup page");
      expect(sent(dispatched).map((command) => command.text)).toEqual(["Now the signup page"]);
    });

    it("sends the agent's own commands as they are", async () => {
      const { container, dispatched } = await open(at(Date.now() - 1_000));
      await type(container, "/review the diff");
      expect(sent(dispatched).map((command) => command.text)).toEqual(["/review the diff"]);
    });

    it("leaves a warm chat and a small chat alone", async () => {
      expect(chip((await open(at(Date.now() + 60_000))).container)).toBeNull();
      document.body.replaceChildren();
      expect(chip((await open(at(Date.now() - 1_000, 90_000))).container)).toBeNull();
    });
  });

  it("keeps the meter, without a number, for an agent that has not reported its context", async () => {
    const { container } = await render(projectionWith({ threads: [idle], messages: said }));
    expect(container.querySelector(".composer-context")?.getAttribute("aria-label")).toBe("Context: no reading yet");
  });

  it("does not compact while a turn runs", async () => {
    const { dispatched } = await render(
      projectionWith({ threads: [{ ...native, status: "working" }], providers, messages: said, usage: fullContext }),
    );
    expect(dispatched.filter((entry) => entry.command.type === "thread.queue")).toEqual([]);
  });

  it("shows a quiet divider instead of the /compact message, with what it saved", async () => {
    const { container, dispatched } = await render(
      projectionWith({
        threads: [native],
        providers,
        messages: [
          ...said,
          { messageId: "m3", threadId, role: "user", text: "/compact" },
        ] as RuntimeProjection["messages"],
        turns: [
          { threadId, turnId: "t1", startedAt: "2026-11-21T10:00:00.000Z" },
          { threadId, turnId: "t2", startedAt: "2026-11-21T10:05:00.000Z" },
        ] as RuntimeProjection["turns"],
        usage: [
          ...fullContext,
          {
            usageId: `${threadId}:t2`,
            threadId,
            turnId: "t2",
            provider: "claude-code",
            recordedAt: "2026-11-21T10:05:30.000Z",
            usage: { contextTokens: 20_000, contextWindow: 200_000 },
          },
        ] as RuntimeProjection["usage"],
      }),
    );
    expect(container.querySelector(".chat-switch-text")?.textContent).toBe("Compacted 180k → 20k tokens");
    expect([...container.querySelectorAll(".chat-message-user")].map((row) => row.textContent)).not.toEqual(
      expect.arrayContaining([expect.stringContaining("/compact")]),
    );
    expect(dispatched.filter((entry) => entry.command.type === "thread.queue")).toEqual([]);
    // What ZLI kept from before the compaction opens under the divider, and the earlier messages stay.
    await act(async () => button(container, "Show what was kept")?.click());
    expect(container.querySelector(".chat-compaction-kept")?.textContent).toContain("Fix the login");
    expect(container.textContent).toContain("Fixed.");

    // The agent compacted its own session, so its next message brings what ZLI kept along.
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message Claude Code"]');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(textarea, "Now the signup page");
      textarea?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button(container, "Send")?.click());
    const sent = dispatched.at(-1)?.command;
    expect(sent).toMatchObject({ type: "thread.queue", threadId, text: "Now the signup page" });
    expect(String(sent?.context)).toMatch(
      /^<kept-by-zli>[\s\S]*### First request\n\n> Fix the login[\s\S]*<\/kept-by-zli>$/u,
    );
  });

  it("asks an agent without a compact command for a summary, then moves the chat to a fresh session", async () => {
    const onSwitchAgent = vi.fn(async () => undefined);
    const first = await render(
      projectionWith({ threads: [idle], messages: said, usage: fullContext }),
      vi.fn(),
      () => undefined,
      false,
      {},
      onSwitchAgent,
    );
    const asked = first.dispatched.find((entry) => entry.command.type === "thread.queue")?.command;
    expect(asked).toMatchObject({ type: "thread.queue", threadId });
    expect(String(asked?.text)).toMatch(/^Compact this conversation:/u);
    expect(onSwitchAgent).not.toHaveBeenCalled();
    document.body.replaceChildren();

    const { container } = await render(
      projectionWith({
        threads: [idle],
        messages: [
          ...said,
          { messageId: "m3", threadId, role: "user", text: String(asked?.text) },
          { messageId: "m4", threadId, turnId: "t2", role: "assistant", text: "## Goal\n\nFix the login." },
        ] as RuntimeProjection["messages"],
      }),
      vi.fn(),
      () => undefined,
      false,
      {},
      onSwitchAgent,
    );
    expect(onSwitchAgent).toHaveBeenCalledWith("droid", undefined);
    expect(container.querySelector(".chat-compaction")?.textContent).toBe("Compacting…");
    expect(container.textContent).not.toContain("Fix the login.");
  });

  it("seeds the fresh session with the summary, and shows it under the divider", async () => {
    const fresh = {
      ...idle,
      threadId: "00000000-0000-4000-8000-000000000402",
      continues: threadId,
    } as ThreadProjection;
    const { container, dispatched } = await render(
      projectionWith({
        threads: [fresh, { ...idle, status: "stopped" }],
        messages: [
          ...said,
          { messageId: "m3", threadId, role: "user", text: "Compact this conversation: write a summary." },
          { messageId: "m4", threadId, turnId: "t2", role: "assistant", text: "Login fixed in auth.ts." },
        ] as RuntimeProjection["messages"],
      }),
    );
    expect(container.querySelector(".chat-switch-text")?.textContent).toBe("Compacted");
    expect(container.querySelector(".chat-compaction ~ .chat-switch")).toBeNull();
    await act(async () => button(container, "Show summary")?.click());
    expect(container.querySelector(".chat-compaction-summary")?.textContent).toContain("Login fixed in auth.ts.");

    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message Droid"]');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(textarea, "Now the signup page");
      textarea?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button(container, "Send")?.click());
    const sent = dispatched.at(-1)?.command;
    expect(sent).toMatchObject({ type: "thread.queue", threadId: fresh.threadId, text: "Now the signup page" });
    expect(String(sent?.context)).toContain("<summary>\nLogin fixed in auth.ts.\n</summary>");
    // Not the old transcript: only the summary, and the person's own words ZLI kept beside it.
    expect(String(sent?.context)).not.toContain("Fixed.");
    expect(String(sent?.context)).toMatch(/<\/summary>\n\n<kept-by-zli>[\s\S]*> Fix the login[\s\S]*<\/kept-by-zli>/u);
  });

  it("jumps between rail prompts outside the currently drawn rows", async () => {
    const messages = Array.from({ length: 500 }, (_, index) => ({
      messageId: `m${index}`,
      threadId,
      role: index % 2 === 0 ? "user" : "assistant",
      text: `message ${index}`,
    })) as RuntimeProjection["messages"];
    const { container } = await render(projectionWith({ threads: [{ ...thread, status: "idle" }], messages }));
    const log = container.querySelector<HTMLElement>(".chat-log");
    if (!log) throw new Error("Chat log did not mount.");
    const scroll = vi.fn();
    log.scrollTo = scroll;
    for (const id of ["m0", "m250", "m498"]) {
      expect(log.querySelector(`[data-turn="${id}"]`)).toBeNull();
      await act(async () => container.querySelector<HTMLButtonElement>(`[data-turn-id="${id}"]`)?.click());
      expect(log.querySelector(`[data-turn="${id}"]`)).not.toBeNull();
      expect(log.querySelectorAll(".chat-message").length).toBeLessThanOrEqual(240);
    }
    expect(scroll).toHaveBeenCalledTimes(3);
  });

  it("draws a long chat's newest messages first and older ones on request", async () => {
    const messages = Array.from({ length: 150 }, (_, index) => ({
      messageId: `m${index}`,
      threadId,
      role: index % 2 === 0 ? "user" : "assistant",
      text: `message ${index}`,
    })) as RuntimeProjection["messages"];
    const { container } = await render(projectionWith({ threads: [{ ...thread, status: "idle" }], messages }));
    const drawn = () => container.querySelectorAll(".chat-message").length;
    const drawnText = () =>
      [...container.querySelectorAll(".chat-message")].map((entry) => entry.textContent).join(" ");
    expect(drawn()).toBe(60);
    expect(drawnText()).toContain("message 149");
    expect(drawnText()).not.toContain("message 0 ");
    const earlier = [...container.querySelectorAll("button")].find(
      (entry) => entry.textContent === "Show earlier messages",
    );
    await act(async () => earlier?.click());
    expect(drawn()).toBe(120);
    await act(async () =>
      [...container.querySelectorAll("button")].find((entry) => entry.textContent === "Show earlier messages")?.click(),
    );
    expect(drawn()).toBe(150);
    expect(drawnText()).toContain("message 0 ");
    expect(
      [...container.querySelectorAll("button")].some((entry) => entry.textContent === "Show earlier messages"),
    ).toBe(false);
  });
  it("reads a chat's stored older messages once every held one is drawn, and says when the oldest are gone", async () => {
    const messages = Array.from({ length: 1_000 }, (_, index) => ({
      messageId: `m${index}`,
      threadId,
      role: index % 2 === 0 ? "user" : "assistant",
      text: `message ${index}`,
    })) as RuntimeProjection["messages"];
    const stored = [
      { messageId: "old-0", threadId, role: "user", text: "the very first question" },
      { messageId: "old-1", threadId, role: "assistant", text: "the very first answer" },
    ];
    const { container, dispatched } = await render(
      projectionWith({ threads: [{ ...thread, status: "idle" }], messages }),
      vi.fn(),
      (command) => (command.type === "thread.history" ? { messages: stored, more: false, lost: true } : undefined),
    );
    const showEarlier = () =>
      [...container.querySelectorAll("button")].find((entry) => entry.textContent === "Show earlier messages");
    const drawnText = () =>
      [...container.querySelectorAll(".chat-message")].map((entry) => entry.textContent).join(" ");
    for (let step = 0; step < 30 && !drawnText().includes("the very first answer"); step += 1)
      await act(async () => showEarlier()?.click());
    const asked = dispatched.filter((request) => request.command.type === "thread.history");
    expect(asked).toHaveLength(1);
    expect(asked[0]?.command).toMatchObject({ threadIds: [threadId], before: "m0", limit: 200 });
    expect(drawnText()).toContain("the very first question");
    expect(container.textContent).toContain("Messages before this are no longer stored.");
    expect(showEarlier()).toBeUndefined();
    // Reading this far up drew at most a few hundred rows; the newest wait below until scrolled back to.
    expect(container.querySelectorAll(".chat-message").length).toBeLessThanOrEqual(240);
    const later = () =>
      [...container.querySelectorAll("button")].find((entry) => entry.textContent === "Show later messages");
    expect(later()).toBeDefined();
    for (let step = 0; step < 30 && later(); step += 1) await act(async () => later()?.click());
    expect(drawnText()).toContain("message 999");
  }, 60_000);
});

describe("ChatView with agents switched off in Settings", () => {
  afterEach(() => {
    updateAppSettings((current) => ({ ...current, agentsOff: [], accountsOff: [] }));
  });

  it("drops an off agent from the other agents, keeps the chat's own one, and brings it back once on", async () => {
    const idle = { ...thread, status: "idle", activeTurnId: undefined } as ThreadProjection;
    const providers = [
      { provider: "droid", displayName: "Droid", status: "found", path: "droid" },
      {
        provider: "claude-code",
        displayName: "Claude Code",
        status: "found",
        path: "claude",
        models: [{ id: "opus", label: "Opus" }],
        login: { status: "signed-in", method: "subscription", plan: "max" },
      },
    ] as RuntimeProjection["providers"];
    // This chat runs on Droid, and Droid is switched off: the chat keeps it, it is just not a new choice.
    updateAppSettings((current) => ({ ...current, agentsOff: ["claude-code", "droid"] }));
    const { container } = await render(
      projectionWith({ threads: [idle], providers }),
      vi.fn(),
      () => undefined,
      false,
      {},
      vi.fn(async () => undefined),
    );
    const agentNames = () =>
      [...document.querySelectorAll<HTMLButtonElement>('[aria-label="Agent"] [role="option"]')].map(
        (agent) => agent.dataset.label,
      );
    await act(async () => button(container, "Model: Auto")?.click());
    // No other agent to offer, so the menu is just this chat's own Droid models.
    expect(agentNames()).toEqual([]);
    expect(document.querySelector('[aria-label="Droid models"]')).not.toBeNull();
    expect(container.querySelector("textarea")?.disabled).not.toBe(true);
    await act(async () => button(container, "Model: Auto")?.click());

    await act(async () => {
      updateAppSettings((current) => ({ ...current, agentsOff: [] }));
    });
    await act(async () => button(container, "Model: Auto")?.click());
    expect(agentNames()).toEqual(["Droid", "Claude Code"]);
  });
});
