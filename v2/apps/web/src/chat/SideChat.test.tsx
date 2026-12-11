// @vitest-environment jsdom

import {
  CommandId,
  EnvironmentId,
  ProjectId,
  type RuntimeProjection,
  type ThreadMessageProjection,
  type ThreadProjection,
} from "@zli-v2/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ZliBridge } from "../runtime/bridge.js";
import { RuntimeProvider } from "../runtime/RuntimeProvider.js";
import { ChatView, type SideStart } from "./ChatView.js";
import { readDraft, resetDraftsForTests, sideDraftKey } from "./drafts.js";
import {
  onSideQuestionRequest,
  requestSideQuestion,
  SideChat,
  sideQuestionRules,
  sideQuestionTranscript,
  sideQuestionUpdate,
} from "./SideChat.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

afterEach(() => {
  document.body.replaceChildren();
});

const projectId = ProjectId.parse("00000000-0000-4000-8000-000000000010");
const worktreeId = "00000000-0000-4000-8000-000000000011";
const threadId = "00000000-0000-4000-8000-000000000401";
const sideThreadId = "00000000-0000-4000-8000-000000000402";

const message = (messageId: string, role: "user" | "assistant", text: string, thread = threadId) =>
  ({ messageId, threadId: thread, role, text }) as ThreadMessageProjection;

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
    threads: [
      { threadId, worktreeId, provider: "droid", status: "working", capabilities: {} } as unknown as ThreadProjection,
    ],
    terminals: [],
    browserTabs: [],
    attention: [],
    lastSequence: 1,
    providers: [{ provider: "droid", displayName: "Droid", status: "found", path: "droid" }],
    ...overrides,
  };
}

function bridgeFor(projection: RuntimeProjection, dispatched: Array<Record<string, unknown>> = []) {
  return {
    runtime: {
      dispatch: async (request: { command: Record<string, unknown> }) => {
        dispatched.push(request.command);
        return { commandId: CommandId.parse("00000000-0000-4000-8000-000000000099"), accepted: true as const };
      },
      getProjection: async () => projection,
      onProjection: () => () => undefined,
      attachTerminal: async () => ({ accepted: true }),
      onTerminal: () => () => undefined,
    },
  } as unknown as ZliBridge;
}

const button = (root: ParentNode, name: string) =>
  [...root.querySelectorAll("button")].find(
    (candidate) => candidate.textContent?.trim() === name || candidate.getAttribute("aria-label") === name,
  );

async function typeAndSubmit(root: ParentNode, text: string) {
  const input = root.querySelector<HTMLTextAreaElement>('textarea[aria-label="Side question"]');
  if (!input) throw new Error("no side question box");
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    setter?.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
}

describe("sideQuestionRules", () => {
  it("says what a side chat is, and keeps a read-only one's hands off", () => {
    const rules = sideQuestionRules();
    expect(rules).toContain("nothing you say here is added to it");
    expect(rules).toContain("Do not edit files");
    const acting = sideQuestionRules({ permissionMode: "full-access" });
    expect(acting).not.toContain("Do not edit files");
    expect(acting).toContain("only when the person asks for it here");
  });

  it("tells the side agent how to pass a message on to the main chat, signed with its own id", () => {
    const rules = sideQuestionRules({ main: { id: "main-1", name: "Codex" }, self: "side-1" });
    expect(rules).toContain("main chat (Codex)");
    expect(rules).toContain('message_agent tool (agent "main-1", as "side-1")');
    expect(rules).toContain("zli send main-1 --as side-1");
    expect(rules).toContain("Send nothing unless the person asks.");
    expect(sideQuestionRules()).not.toContain("message_agent");
  });
});

describe("sideQuestionTranscript", () => {
  it("carries the main chat as text, and says when it is empty", () => {
    const text = sideQuestionTranscript(
      [message("m1", "user", "Rename the helper"), message("m2", "assistant", "Renamed it.")],
      () => "Droid",
    );
    expect(text).toContain("<main-chat>");
    expect(text).toContain("Rename the helper");
    expect(text).toContain("## Droid");
    expect(sideQuestionTranscript([], () => "Droid")).toBe("The main chat has no messages yet.");
  });
});

describe("sideQuestionUpdate", () => {
  const said = [message("m1", "user", "One"), message("m2", "assistant", "Two"), message("m3", "user", "Three")];

  it("sends only what was said after the last message the side agent read", () => {
    const update = sideQuestionUpdate(said, "m1", () => "Droid");
    expect(update).toContain("Two");
    expect(update).toContain("Three");
    expect(update).not.toContain("One");
  });

  it("sends nothing when nothing is new or the message is gone", () => {
    expect(sideQuestionUpdate(said, "m3", () => "Droid")).toBeUndefined();
    expect(sideQuestionUpdate(said, "edited-away", () => "Droid")).toBeUndefined();
  });

  it("sends the whole chat when the side agent saw it empty", () => {
    expect(sideQuestionUpdate(said, undefined, () => "Droid")).toContain("One");
  });
});

describe("requestSideQuestion", () => {
  it("reaches the listeners until they stop listening", () => {
    const listener = vi.fn();
    const stop = onSideQuestionRequest(listener);
    requestSideQuestion();
    stop();
    requestSideQuestion();
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe("SideChat", () => {
  it("sends a finished answer to the chat, but not one still being written", async () => {
    const side = (status: string, answer: string) =>
      projectionWith({
        threads: [
          { threadId: sideThreadId, worktreeId, provider: "droid", status, capabilities: {} } as ThreadProjection,
        ],
        messages: [
          message("s1", "user", "What does the helper do?", sideThreadId),
          message("s2", "assistant", answer, sideThreadId),
        ],
      });
    const onSendToChat = vi.fn();
    const render = async (projection: RuntimeProjection) => {
      const container = document.createElement("div");
      document.body.append(container);
      await act(async () => {
        createRoot(container).render(
          <RuntimeProvider bridge={bridgeFor(projection)}>
            <SideChat
              threadId={sideThreadId}
              starting={false}
              error={undefined}
              onAsk={async () => true}
              onClose={() => undefined}
              onSendToChat={onSendToChat}
            />
          </RuntimeProvider>,
        );
      });
      return container;
    };

    const busy = await render(side("working", "It formats"));
    expect(busy.textContent).toContain("What does the helper do?");
    expect(button(busy, "Send to chat")).toBeUndefined();
    expect(button(busy, "Copy reply")).toBeUndefined();
    // The thread reads like the main chat: its bubbles, its replies, and its working line.
    expect(busy.querySelector(".chat-message-user")?.textContent).toContain("What does the helper do?");
    expect(busy.querySelector(".chat-message-assistant .markdown")?.textContent).toContain("It formats");
    expect(busy.querySelector('.chat-working [role="status"]')?.textContent).toBe("Thinking");
    expect(busy.textContent).not.toContain("Reads this chat");
    expect(busy.querySelector("textarea")?.getAttribute("placeholder")).toBe("Ask a side question");

    const done = await render(side("idle", "It formats dates."));
    expect(done.querySelector(".chat-working")).toBeNull();
    expect(button(done, "Copy reply")).toBeDefined();
    await act(async () => button(done, "Send to chat")?.click());
    expect(onSendToChat).toHaveBeenCalledWith("It formats dates.");
    expect(button(done, "In the message box")).toBeDefined();
  });

  it("says why it cannot ask yet, and keeps asking off", async () => {
    const onAsk = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    await act(async () => {
      createRoot(container).render(
        <RuntimeProvider bridge={bridgeFor(projectionWith())}>
          <SideChat
            threadId={undefined}
            starting={false}
            error={undefined}
            blocked="Side questions start after the first message."
            onAsk={onAsk}
            onClose={() => undefined}
            controls={<span className="test-controls" />}
            below={<span className="test-below" />}
          />
        </RuntimeProvider>,
      );
    });
    expect(container.querySelector(".side-chat-blocked")?.textContent).toBe(
      "Side questions start after the first message.",
    );
    expect(container.querySelector<HTMLButtonElement>('button[aria-label="Ask"]')?.disabled).toBe(true);
    // The pickers sit where the main message box keeps them: the model by send, permissions under the box.
    expect(container.querySelector(".composer-footer .test-controls")).toBeTruthy();
    expect(container.querySelector(".composer-below .test-below")).toBeTruthy();
    const box = container.querySelector("textarea");
    await act(async () => {
      box?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(onAsk).not.toHaveBeenCalled();
  });

  it("keeps the question and its image when sending fails, and sends them on the next try", async () => {
    const onAsk = vi.fn(async () => false);
    const container = document.createElement("div");
    document.body.append(container);
    await act(async () => {
      createRoot(container).render(
        <RuntimeProvider bridge={bridgeFor(projectionWith())}>
          <SideChat threadId={undefined} starting={false} error={undefined} onAsk={onAsk} onClose={() => undefined} />
        </RuntimeProvider>,
      );
    });
    const picker = container.querySelector<HTMLInputElement>('input[type="file"]');
    if (!picker) throw new Error("no file picker");
    const image = new File(["png"], "shot.png", { type: "image/png" });
    Object.defineProperty(picker, "files", { value: [image], configurable: true });
    await act(async () => {
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(container.querySelector('[aria-label="Attachments"]')?.textContent).toContain("shot.png");
    await typeAndSubmit(container, "What is wrong here?");
    await vi.waitFor(() => expect(onAsk).toHaveBeenCalledTimes(1));
    expect(container.querySelector("textarea")?.value).toBe("What is wrong here?");
    expect(container.querySelector('[aria-label="Attachments"]')?.textContent).toContain("shot.png");
    onAsk.mockImplementation(async () => true);
    await typeAndSubmit(container, "What is wrong here?");
    await vi.waitFor(() => expect(onAsk).toHaveBeenCalledTimes(2));
    expect(container.querySelector("textarea")?.value).toBe("");
    const [question, uploads] = onAsk.mock.calls[1] as unknown as [string, Array<{ name: string; mimeType: string }>];
    expect(question).toContain("What is wrong here?");
    expect(uploads).toEqual([expect.objectContaining({ name: "shot.png", mimeType: "image/png" })]);
    expect(container.querySelector('[aria-label="Attachments"]')).toBeNull();
  });
});

describe("ChatView side question", () => {
  it("opens from the shortcut, asks with the main chat as context, and follows up with what is new", async () => {
    const projection = projectionWith({
      messages: [message("m1", "user", "Rename the helper"), message("m2", "assistant", "Working on it.")],
    });
    const dispatched: Array<Record<string, unknown>> = [];
    const onAskAside = vi.fn(async () => ({ threadId: sideThreadId }));
    const container = document.createElement("div");
    document.body.append(container);
    await act(async () => {
      createRoot(container).render(
        <RuntimeProvider bridge={bridgeFor(projection, dispatched)}>
          <ChatView
            projection={projection}
            thread={projection.threads[0] as ThreadProjection}
            worktree={projection.worktrees[0]}
            onOpenDiff={() => undefined}
            onRestart={() => undefined}
            onAskAside={onAskAside}
            onCloseAside={() => undefined}
            active
          />
        </RuntimeProvider>,
      );
    });
    // The side question sits in the message box's + menu, and leaves it while the panel is open.
    const sideItem = async () => {
      await act(async () => button(container, "Add")?.click());
      const item = [...document.querySelectorAll('[role="menu"] .menu-item-label')].find(
        (label) => label.textContent === "Ask a side question",
      );
      await act(async () => button(container, "Add")?.click());
      return item;
    };
    expect(await sideItem()).toBeDefined();
    await act(async () => requestSideQuestion());
    const panel = container.querySelector('aside[aria-label="Side question"]');
    expect(panel).not.toBeNull();
    expect(await sideItem()).toBeUndefined();

    await typeAndSubmit(container, "Which file has the helper?");
    expect(onAskAside).toHaveBeenCalledTimes(1);
    const [question, start] = onAskAside.mock.calls[0] as unknown as [string, SideStart];
    expect(question).toBe("Which file has the helper?");
    // A fork: its rules name the main chat to pass messages to, and the conversation goes as text for an agent
    // that cannot fork the main chat's own session.
    expect(start.threadId).toBeTruthy();
    expect(start.context).toContain(`agent "${threadId}"`);
    expect(start.context).toContain(`as "${start.threadId}"`);
    expect(start.forkContext).toContain("Rename the helper");
    expect(start.forkContext).toContain("<main-chat>");
    expect(start.permissionMode).toBe("read-only");

    // Nothing new in the main chat, so the follow-up goes to the side chat on its own.
    await typeAndSubmit(container, "And its test?");
    const followUp = dispatched.find((command) => command.type === "thread.queue" && command.threadId === sideThreadId);
    expect(followUp?.text).toBe("And its test?");
    expect(followUp?.context).toBeUndefined();
    // The main chat got none of it.
    expect(dispatched.some((command) => command.threadId === threadId)).toBe(false);
  });
});

describe("ChatView side question draft", () => {
  it("keeps an unsent side question when the chat is left, and opens with it on coming back", async () => {
    resetDraftsForTests();
    const projection = projectionWith({
      messages: [message("m1", "user", "Rename the helper"), message("m2", "assistant", "Renamed it.")],
    });
    const onAskAside = vi.fn(async () => ({ threadId: sideThreadId }));
    const render = async () => {
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      await act(async () => {
        root.render(
          <RuntimeProvider bridge={bridgeFor(projection)}>
            <ChatView
              projection={projection}
              thread={projection.threads[0] as ThreadProjection}
              worktree={projection.worktrees[0]}
              onOpenDiff={() => undefined}
              onRestart={() => undefined}
              onAskAside={onAskAside}
              onCloseAside={() => undefined}
              active
            />
          </RuntimeProvider>,
        );
      });
      return { container, root };
    };
    const sideBox = (root: ParentNode) =>
      root.querySelector<HTMLTextAreaElement>('textarea[aria-label="Side question"]');

    const first = await render();
    expect(sideBox(first.container)).toBeNull();
    await act(async () => requestSideQuestion());
    await act(async () => {
      const input = sideBox(first.container) as HTMLTextAreaElement;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(input, "Is this flag used?");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    // Switching to another chat unmounts this one.
    await act(async () => first.root.unmount());
    expect(readDraft(sideDraftKey(threadId))).toBe("Is this flag used?");

    const back = await render();
    expect(sideBox(back.container)?.value).toBe("Is this flag used?");
    await typeAndSubmit(back.container, "Is this flag used?");
    expect(onAskAside).toHaveBeenCalledTimes(1);
    // Asked, so nothing is left unsent.
    expect(readDraft(sideDraftKey(threadId))).toBe("");
    await act(async () => back.root.unmount());
  });
});
