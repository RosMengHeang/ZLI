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
import { attachedText, QUOTE_KIND, splitAttachedContext } from "./attachedContext.js";
import { ChatView } from "./ChatView.js";
import { captureSelectionQuote, clipQuoteText, MAX_QUOTE_CHARS, quoteBlock, quoteLabel } from "./citations.js";
import { SideChat } from "./SideChat.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

afterEach(() => {
  window.getSelection()?.removeAllRanges();
  document.body.replaceChildren();
});

const projectId = ProjectId.parse("00000000-0000-4000-8000-000000000010");
const worktreeId = "00000000-0000-4000-8000-000000000011";
const threadId = "00000000-0000-4000-8000-000000000501";
const sideThreadId = "00000000-0000-4000-8000-000000000502";

const msg = (messageId: string, role: "user" | "assistant", text: string, thread = threadId) =>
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
      { threadId, worktreeId, provider: "droid", status: "idle", capabilities: {} } as unknown as ThreadProjection,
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

/** Selects text inside a DOM text node and mocks Range.getBoundingClientRect (jsdom returns zeros). */
function selectTextNode(node: Text, start = 0, end = node.data.length) {
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, end);
  range.getBoundingClientRect = () =>
    ({
      top: 120,
      left: 100,
      bottom: 138,
      right: 240,
      width: 140,
      height: 18,
      x: 100,
      y: 120,
      toJSON: () => ({}),
    }) as DOMRect;
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

function firstTextNode(element: Element): Text {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  const node = walker.nextNode();
  if (!node) throw new Error("no text node found");
  return node as Text;
}

const nextFrame = () => new Promise((resolve) => window.requestAnimationFrame(resolve));

/**
 * Selects text and releases the mouse until the selection toolbar shows. An active composer takes focus a few
 * frames after mount, and in jsdom that focus clears the selection, so one attempt can lose the race.
 */
async function selectUntilToolbar(host: HTMLElement, node: Text, start: number, end: number, target: HTMLElement) {
  await vi.waitFor(async () => {
    await act(async () => {
      selectTextNode(node, start, end);
      target.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      await nextFrame();
    });
    expect(host.querySelector(".selection-toolbar")).toBeTruthy();
  });
}

const findButton = (root: ParentNode, label: string) =>
  [...root.querySelectorAll("button")].find(
    (candidate) => candidate.textContent?.trim() === label || candidate.getAttribute("aria-label") === label,
  );

describe("quoteBlock and attachedContext", () => {
  it("round-trips a cited quote with its source message id and optional comment", () => {
    const block = quoteBlock({
      id: "q1",
      text: "First line\nSecond line",
      messageId: "m-42",
      role: "assistant",
      note: "Why is this needed?",
    });
    const split = splitAttachedContext(`Explain this\n\n${block}`);
    expect(split.body).toBe("Explain this");
    expect(split.attachments).toHaveLength(1);
    expect(split.attachments[0]).toMatchObject({
      kind: QUOTE_KIND,
      source: "m-42",
      label: quoteLabel("First line\nSecond line"),
    });
    const shown = attachedText(split.attachments[0] as never);
    expect(shown).toContain("> First line\n> Second line");
    expect(shown).toContain("Comment: Why is this needed?");
  });

  it("clips oversized selections to MAX_QUOTE_CHARS", () => {
    const huge = "a".repeat(MAX_QUOTE_CHARS + 500);
    const clipped = clipQuoteText(huge);
    expect(clipped).toContain(`(cut at ${MAX_QUOTE_CHARS.toLocaleString("en-US")} characters)`);
    expect(clipped.length).toBeLessThan(huge.length);
  });
});

describe("captureSelectionQuote", () => {
  it("captures text within one message and ignores buttons and cross-message selections", () => {
    const host = document.createElement("div");
    host.innerHTML = `
      <article data-citation-message="m1" data-citation-role="assistant">
        <p id="p1">Alpha beta gamma</p>
        <div data-citation-ignore="true"><button id="b1">Copy</button></div>
      </article>
      <article data-citation-message="m2" data-citation-role="user">
        <p id="p2">Delta epsilon</p>
      </article>
    `;
    document.body.append(host);

    const p1Text = firstTextNode(host.querySelector("#p1") as Element);
    selectTextNode(p1Text, 6, 10);
    const captured = captureSelectionQuote(host);
    expect(captured?.quote).toMatchObject({ messageId: "m1", role: "assistant", text: "beta" });

    // Ignored interactive chrome returns undefined.
    const btnText = firstTextNode(host.querySelector("#b1") as Element);
    selectTextNode(btnText);
    expect(captureSelectionQuote(host)).toBeUndefined();

    // Cross-message selection returns undefined.
    const p2Text = firstTextNode(host.querySelector("#p2") as Element);
    const cross = document.createRange();
    cross.setStart(p1Text, 0);
    cross.setEnd(p2Text, 5);
    cross.getBoundingClientRect = () =>
      ({ top: 100, left: 100, bottom: 140, right: 200, width: 100, height: 40 }) as DOMRect;
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(cross);
    expect(captureSelectionQuote(host)).toBeUndefined();
  });
});

describe("ChatView and SideChat citations", () => {
  it("cites selected assistant text into the main composer and sends it as a quote block", async () => {
    const dispatched: Array<Record<string, unknown>> = [];
    const projection = projectionWith({
      messages: [
        msg("m1", "user", "Check the retry loop"),
        msg("m2", "assistant", "The retry loop backs off exponentially up to 30 seconds."),
      ],
    });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <RuntimeProvider bridge={bridgeFor(projection, dispatched)}>
          <ChatView
            projection={projection}
            thread={projection.threads[0] as ThreadProjection}
            worktree={projection.worktrees[0]}
            onOpenDiff={() => undefined}
            onRestart={() => undefined}
            active
            onAskAside={async () => ({ threadId: sideThreadId })}
          />
        </RuntimeProvider>,
      );
    });

    const assistantEl = host.querySelector('[data-citation-message="m2"]') as HTMLElement;
    expect(assistantEl).toBeTruthy();
    const log = host.querySelector(".chat-log") as HTMLElement;

    await selectUntilToolbar(host, firstTextNode(assistantEl), 4, 24, log);

    const citeBtn = findButton(host, "Cite");
    expect(citeBtn).toBeTruthy();
    expect(findButton(host, "Side chat")).toBeTruthy();

    await act(async () => {
      citeBtn?.click();
    });

    // Quote chip appears in the main composer.
    const chipBtn = host.querySelector(".composer-chip.is-quote .composer-chip-button") as HTMLButtonElement;
    expect(chipBtn?.textContent).toContain("retry loop backs off");

    // Click the quote chip to attach an optional comment.
    await act(async () => {
      chipBtn.click();
    });
    const noteInput = host.querySelector<HTMLInputElement>('input[aria-label="Comment on quote"]');
    expect(noteInput).toBeTruthy();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(noteInput, "Make it 10 seconds");
      noteInput?.dispatchEvent(new Event("input", { bubbles: true }));
    });

    // Type a message and submit.
    const textarea = host.querySelector<HTMLTextAreaElement>("form.composer textarea");
    expect(textarea).toBeTruthy();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(textarea, "Adjust this cap");
      textarea?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      textarea?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });

    const sendCmd = dispatched.find((cmd) => cmd.type === "thread.queue");
    expect(sendCmd).toBeTruthy();
    const sentText = String(sendCmd?.text ?? "");
    expect(sentText).toContain("Adjust this cap");
    expect(sentText).toContain('<zli-context kind="quote"');
    expect(sentText).toContain('source="m2"');
    expect(sentText).toContain("Comment: Make it 10 seconds");

    await act(async () => root.unmount());
  });

  it("opens Side chat seeded with the selected quote and submits it with the question", async () => {
    const onAskAside = vi.fn(async () => ({ threadId: sideThreadId }));
    const projection = projectionWith({
      messages: [msg("m2", "assistant", "Rate limiting uses a token bucket per workspace.")],
    });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <RuntimeProvider bridge={bridgeFor(projection)}>
          <ChatView
            projection={projection}
            thread={projection.threads[0] as ThreadProjection}
            worktree={projection.worktrees[0]}
            onOpenDiff={() => undefined}
            onRestart={() => undefined}
            active
            onAskAside={onAskAside}
          />
        </RuntimeProvider>,
      );
    });

    const assistantEl = host.querySelector('[data-citation-message="m2"]') as HTMLElement;
    const log = host.querySelector(".chat-log") as HTMLElement;

    await selectUntilToolbar(host, firstTextNode(assistantEl), 0, 32, log);

    await act(async () => {
      const sideChatBtn = findButton(host, "Side chat");
      expect(sideChatBtn).toBeTruthy();
      sideChatBtn?.click();
    });

    // Side chat opens with the quote chip ready, without auto-sending.
    expect(onAskAside).not.toHaveBeenCalled();
    expect(host.querySelector(".side-chat-composer .composer-chip.is-quote")).toBeTruthy();

    const sideInput = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Side question"]');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(sideInput, "Where is the bucket size defined?");
      sideInput?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      sideInput?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });

    expect(onAskAside).toHaveBeenCalledTimes(1);
    const asked = (onAskAside.mock.calls[0] as unknown[] | undefined)?.[0] as string;
    expect(asked).toContain("Where is the bucket size defined?");
    expect(asked).toContain('<zli-context kind="quote"');
    expect(asked).toContain('source="m2"');

    await act(async () => root.unmount());
  });

  it("supports citing inside SideChat and falls back Go to source to the main chat", async () => {
    const onAsk = vi.fn();
    const onCiteToMain = vi.fn();
    const onJumpToMainMessage = vi.fn();
    const quotedMain = quoteBlock({ id: "q-main", text: "from main", messageId: "main-1", role: "assistant" });
    const projection = projectionWith({
      threads: [
        {
          threadId: sideThreadId,
          worktreeId,
          provider: "droid",
          status: "idle",
          capabilities: {},
        } as unknown as ThreadProjection,
      ],
      messages: [
        msg("s1", "user", `What does this mean?\n\n${quotedMain}`, sideThreadId),
        msg("s2", "assistant", "It configures the worker pool size.", sideThreadId),
      ],
    });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <RuntimeProvider bridge={bridgeFor(projection)}>
          <SideChat
            threadId={sideThreadId}
            starting={false}
            error={undefined}
            onAsk={onAsk}
            onClose={() => undefined}
            onCiteToMain={onCiteToMain}
            onJumpToMainMessage={onJumpToMainMessage}
          />
        </RuntimeProvider>,
      );
    });

    // Expand the quote tag in the side chat user message and click Go to source -> falls back to main chat.
    const quoteTag = host.querySelector<HTMLButtonElement>(".chat-context-tag.is-quote");
    expect(quoteTag).toBeTruthy();
    await act(async () => {
      quoteTag?.click();
    });
    const jumpBtn = findButton(host, "Go to source");
    expect(jumpBtn).toBeTruthy();
    await act(async () => {
      jumpBtn?.click();
    });
    expect(onJumpToMainMessage).toHaveBeenCalledWith("main-1");

    // Select text inside the side chat assistant reply -> offers Cite and To chat.
    const sideReply = host.querySelector('[data-citation-message="s2"]') as HTMLElement;
    const sideLog = host.querySelector(".side-chat-log") as HTMLElement;
    await selectUntilToolbar(host, firstTextNode(sideReply), 18, 34, sideLog);

    const toChatBtn = findButton(host, "To chat");
    expect(findButton(host, "Cite")).toBeTruthy();
    expect(toChatBtn).toBeTruthy();
    await act(async () => {
      toChatBtn?.click();
    });
    expect(onCiteToMain).toHaveBeenCalledWith(expect.objectContaining({ messageId: "s2", text: "worker pool size" }));

    await act(async () => root.unmount());
  });
});
