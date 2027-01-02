// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ZliBridge } from "../runtime/bridge.js";
import { RuntimeProvider } from "../runtime/RuntimeProvider.js";
import { type PendingRequest, RequestPager } from "./RequestCard.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root;
let container: HTMLElement;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.useRealTimers();
});

const pending = (
  requestId: string,
  payload: Record<string, unknown>,
  extra: Partial<PendingRequest> & { kind?: string } = {},
): PendingRequest => {
  const { kind = "approval", ...rest } = extra;
  return {
    request: { requestId, threadId: "t1", kind, payload } as unknown as PendingRequest["request"],
    provider: "claude-code",
    displayName: "Claude Code",
    onRespond: vi.fn(async () => undefined),
    onAnswer: vi.fn(async () => undefined),
    ...rest,
  };
};
const show = (...requests: PendingRequest[]) => act(async () => root.render(<RequestPager requests={requests} />));
const card = () =>
  [...container.querySelectorAll<HTMLElement>("section.chat-request")].find((entry) => !entry.closest("[hidden]"));
const button = (name: string) =>
  [...(card()?.querySelectorAll("button") ?? [])].find(
    (entry) => entry.textContent?.trim() === name || entry.getAttribute("aria-label") === name,
  );
const press = (target: Element | undefined | null, key: string, init: KeyboardEventInit = {}) =>
  act(async () => target?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, ...init })));
const click = (name: string, detail = 1) =>
  act(async () => button(name)?.dispatchEvent(new MouseEvent("click", { bubbles: true, detail })));

const chooseFromMenu = (name: string) =>
  act(async () =>
    [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      .find((entry) => entry.textContent === name)
      ?.click(),
  );

const bash = { toolName: "Bash", input: { command: "pnpm test" } };

describe("approval card", () => {
  it("keeps No then Yes at the end, with the wider choices in the menu beside Yes", async () => {
    const request = pending("r1", bash);
    await show(request);
    const names = [...(card()?.querySelectorAll(".chat-request-main button") ?? [])].map((entry) =>
      entry.getAttribute("aria-label"),
    );
    expect(names).toEqual(["Reject", "Approve", "More ways to approve"]);
    await click("More ways to approve");
    expect([...document.querySelectorAll('[role="menuitem"]')].map((entry) => entry.textContent)).toEqual([
      "Approve once",
      "Allow Bash for this chat",
    ]);
    await chooseFromMenu("Allow Bash for this chat");
    expect(request.onRespond).toHaveBeenCalledWith({ approved: true, scope: "session" });
  });

  it("shows the whole command, however long", async () => {
    const command = `${"echo step\n".repeat(400)}rm -rf ~/work`;
    await show(pending("r1", { toolName: "Bash", input: { command } }));
    expect(card()?.querySelector(".chat-request-term")?.textContent).toBe(command);
  });

  it("keeps the lines of a command that comes only as the request's title", async () => {
    const payload = { toolName: "Run ls\nrm -rf ~/work", input: {}, options: [] };
    await show(pending("r1", payload, { provider: "gemini", displayName: "Gemini" }));
    expect(card()?.querySelector(".chat-request-title")?.textContent).toBe("Gemini asks to continue");
    const lines = [...(card()?.querySelectorAll(".chat-request-heading .chat-request-line") ?? [])];
    expect(lines.map((line) => line.textContent)).toEqual(["Run ls\n", "rm -rf ~/work"]);
  });

  it("makes Decline and stop the plain no when Codex offers no other", async () => {
    const request = pending("r1", { command: "ls", availableDecisions: ["accept", "cancel"] }, { provider: "codex" });
    await show(request);
    expect(button("Decline and stop")?.closest(".chat-request-main")).not.toBeNull();
    await press(card(), "n");
    expect(request.onRespond).toHaveBeenCalledWith({ decision: "cancel" });
  });

  it("answers Y and N only from inside the card, and never takes focus", async () => {
    const request = pending("r1", bash);
    await show(request);
    expect(document.activeElement).toBe(document.body);
    await press(document.body, "y");
    await press(card(), "y", { metaKey: true });
    await press(card(), "y", { repeat: true });
    expect(request.onRespond).not.toHaveBeenCalled();
    await press(card(), "n");
    expect(request.onRespond).toHaveBeenCalledWith({ approved: false });
  });

  it("gives Y no meaning when the agent offers no answer for this request alone", async () => {
    const request = pending("r1", {
      toolName: "Edit a.ts",
      input: { path: "a.ts" },
      options: [
        { optionId: "always", name: "Always allow", kind: "allow_always" },
        { optionId: "no", name: "Reject", kind: "reject_once" },
      ],
    });
    await show(request);
    await press(card(), "y");
    expect(request.onRespond).not.toHaveBeenCalled();
    expect(button("Always allow")?.classList.contains("btn-primary")).toBe(false);
  });

  it("ignores the second click of a double-click, which can land on the next request", async () => {
    const request = pending("r1", bash);
    await show(request);
    await click("Approve", 2);
    expect(request.onRespond).not.toHaveBeenCalled();
  });

  it("offers full access only when the caller does, and says what it means", async () => {
    await show(pending("r1", bash));
    await click("More ways to approve");
    expect(document.querySelector('[role="menu"]')?.textContent).not.toContain("Give full access");
    await click("More ways to approve");
    const onFullAccess = vi.fn(async () => undefined);
    const buddy = { buddyId: "b1", name: "Mochi", color: "jade", look: "critter" } as PendingRequest["buddy"];
    const request = pending("r1", bash, { buddy, onFullAccess });
    await show(request);
    expect(card()?.querySelector(".chat-request-title")?.textContent).toBe("Mochi wants to run a command");
    expect(card()?.querySelector(".chat-request-mark .buddy-avatar")).not.toBeNull();
    await click("More ways to approve");
    expect(document.querySelector('[title="Mochi will stop asking before it acts."]')).not.toBeNull();
    await chooseFromMenu("Give full access");
    expect(onFullAccess).toHaveBeenCalledOnce();
    expect(request.onRespond).not.toHaveBeenCalled();
  });

  it("locks while an answer is on its way, keeps focus, and offers the choices again if it stays open", async () => {
    vi.useFakeTimers();
    const request = pending("r1", bash);
    await show(request);
    button("Approve")?.focus();
    await click("Approve");
    await click("Reject");
    expect(request.onRespond).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(button("Approve"));
    await act(async () => vi.advanceTimersByTime(1_500));
    await click("Reject");
    expect(request.onRespond).toHaveBeenCalledTimes(2);
  });

  it("says when an answer did not land, and when it did", async () => {
    await show(pending("r1", bash, { onRespond: async () => Promise.reject(new Error("The runtime is not ready.")) }));
    await click("Approve");
    expect(card()?.querySelector('[role="alert"]')?.textContent).toBe(
      "That didn't reach Claude Code. Try again. The runtime is not ready.",
    );
    expect(button("Approve")?.getAttribute("aria-disabled")).toBeNull();
    await show(pending("r2", bash, { onRespond: async () => true }));
    await click("Approve");
    expect(card()?.querySelector('[role="status"]')?.textContent).toContain("Answer sent.");
  });

  it("moves focus to the same arrow when paging, so the keyboard stays in the card", async () => {
    await show(pending("r1", bash), pending("r2", { toolName: "Write", input: { file_path: "a.ts", content: "x" } }));
    button("Next request")?.focus();
    await click("Next request");
    expect(card()?.querySelector(".chat-request-count")?.textContent).toBe("2 of 2");
    expect(document.activeElement).toBe(button("Next request"));
  });
});

describe("request identity", () => {
  it("starts a new card, without focus, when another chat's request carries the same id", async () => {
    const first = pending("0", bash);
    await show(first);
    button("Approve")?.focus();
    const other = pending("0", { toolName: "Bash", input: { command: "rm -rf ~" } });
    await show({ ...other, request: { ...other.request, threadId: "t2" as typeof other.request.threadId } });
    expect(card()?.textContent).toContain("rm -rf ~");
    expect(document.activeElement).toBe(document.body);
  });

  it("says that nothing more came when only a folder is known", async () => {
    await show(pending("r1", { itemId: "fc-1", grantRoot: "/w" }, { provider: "codex", displayName: "Codex" }));
    expect(card()?.textContent).toContain("Codex sent nothing more with this request.");
  });
});

describe("question card", () => {
  const questions = {
    questions: [
      { id: "q1", header: "Scope", question: "How much?", options: [{ label: "Some" }, { label: "All" }] },
      { id: "q2", header: "Notes", question: "Anything else?" },
    ],
  };

  it("moves on after a pick, names the questions still open, and sends every answer", async () => {
    vi.useFakeTimers();
    const request = pending("r1", questions, { kind: "user-input" });
    await show(request);
    await press(document.body, "2");
    expect(card()?.querySelector(".is-picked")).toBeNull();
    await press(card(), "2");
    await act(async () => vi.advanceTimersByTime(200));
    expect(card()?.querySelector(".chat-request-ask")?.textContent).toBe("Anything else?");
    const send = button("Send answers");
    expect(send?.disabled).toBe(true);
    const field = card()?.querySelector<HTMLInputElement>('input[type="text"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, "1 fix");
      field?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    // A digit typed into the field is text, not a pick.
    await press(field, "1");
    await click("Send answers");
    expect(request.onAnswer).toHaveBeenCalledWith({ q1: "All", q2: "1 fix" });
  });

  it("gives each question a tab that says whether it is answered and goes back to it", async () => {
    vi.useFakeTimers();
    await show(pending("r1", questions, { kind: "user-input" }));
    const tabs = () =>
      [...(card()?.querySelectorAll('[role="tab"]') ?? [])].map((tab) => tab.getAttribute("aria-label"));
    expect(tabs()).toEqual(["Scope", "Notes"]);
    expect(card()?.querySelector(".chat-request-title")?.textContent).toBe("Claude Code asks");
    await press(card(), "1");
    await act(async () => vi.advanceTimersByTime(200));
    expect(tabs()).toEqual(["Scope, answered", "Notes"]);
    await click("Scope, answered");
    expect(card()?.querySelector(".chat-request-ask")?.textContent).toBe("How much?");
    expect(card()?.querySelector(".is-picked")?.textContent).toContain("Some");
    const panel = card()?.querySelector('[role="tabpanel"]');
    expect(document.getElementById(panel?.getAttribute("aria-labelledby") ?? "")).toBe(button("Scope, answered"));
  });

  it("names only the open tab past four questions, and drops the tabs when they would be too thin", async () => {
    const many = (count: number) => ({
      questions: Array.from({ length: count }, (_, index) => ({
        id: `q ${index}`,
        header: `Topic ${index + 1}`,
        question: "Which?",
      })),
    });
    await show(pending("r1", many(6), { kind: "user-input" }));
    expect(card()?.querySelectorAll('[role="tab"]')).toHaveLength(6);
    const tabs = () => [...(card()?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [])];
    expect(tabs().map((tab) => tab.textContent)).toEqual(["1Topic 1", "2", "3", "4", "5", "6"]);
    await act(async () => tabs()[4]?.click());
    expect(tabs().map((tab) => tab.textContent)).toEqual(["1", "2", "3", "4", "5Topic 5", "6"]);
    expect(card()?.querySelector(".chat-request-title")?.textContent).toBe("Claude Code asks · 0 of 6 answered");
    await show(pending("r2", many(9), { kind: "user-input" }));
    expect(card()?.querySelector('[role="tab"]')).toBeNull();
    expect(card()?.querySelector(".chat-request-title")?.textContent).toBe("Claude Code asks · 0 of 9 answered");
    expect(card()?.querySelector(".chat-request-topic")?.textContent).toBe("Topic 1 · 1 of 9");
  });

  it("leads with the chat's name, over the question, when it shows outside that chat", async () => {
    const chat = { title: "Add a health check", onOpen: vi.fn(), advice: "Lead would say Some." };
    await show(pending("r1", questions, { kind: "user-input", chat }));
    expect(card()?.querySelector(".chat-request-answers .chat-request-head")).toBeNull();
    expect(card()?.querySelector(".chat-request-title")?.textContent).toBe(
      "Add a health checkClaude Code has 2 questions",
    );
    expect(card()?.textContent).toContain("Lead would say Some.");
  });

  it("ignores the second click of a double-click, which lands on the next question", async () => {
    await show(pending("r1", questions, { kind: "user-input" }));
    const option = card()?.querySelector(".chat-request-option");
    const tap = (detail: number) =>
      act(async () => option?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail })));
    await tap(2);
    expect(card()?.querySelector(".is-picked")).toBeNull();
    await tap(1);
    expect(card()?.querySelector(".is-picked")).not.toBeNull();
  });

  it("stays on the question while arrow keys walk through its choices", async () => {
    vi.useFakeTimers();
    await show(pending("r1", questions, { kind: "user-input" }));
    const second = card()?.querySelectorAll<HTMLInputElement>('input[type="radio"]')[1];
    await press(second, "ArrowDown");
    await act(async () => second?.click());
    await act(async () => vi.advanceTimersByTime(500));
    expect(card()?.querySelector(".chat-request-ask")?.textContent).toBe("How much?");
    expect(second?.checked).toBe(true);
  });

  it.each([false, true])("holds back a key pasted into an answer, masked: %s", async (isSecret) => {
    const key = ["sk", "live", "aB3dE5fG7hJ9kL2mN4pQ6rS8"].join("_");
    const request = pending(
      "r1",
      { questions: [{ id: "q1", question: "Which key?", isOther: true, isSecret }] },
      {
        kind: "user-input",
        projectId: "40000000-0000-4000-8000-000000000001",
      },
    );
    const bridge = {
      runtime: {
        dispatch: async () => ({ accepted: true, result: { refs: [`STRIPE_SECRET_KEY:${"c".repeat(22)}`] } }),
        onProjection: () => () => undefined,
        getProjection: async () => undefined,
      },
      app: {},
    } as unknown as ZliBridge;
    await act(async () =>
      root.render(
        <RuntimeProvider bridge={bridge}>
          <RequestPager requests={[request]} />
        </RuntimeProvider>,
      ),
    );
    const paste = Object.assign(new Event("paste", { bubbles: true, cancelable: true }), {
      clipboardData: { getData: () => key },
    });
    await act(async () => card()?.querySelector(".chat-request-other input")?.dispatchEvent(paste));
    expect(paste.defaultPrevented).toBe(true);
    await click("Save secret");
    await click("Send answer");
    const [answers] = vi.mocked(request.onAnswer).mock.calls[0] ?? [];
    expect(answers?.q1).toContain("zli secret run STRIPE_SECRET_KEY:");
    expect(answers?.q1).not.toContain(key);
  });

  it("keeps a typed answer in its field when it passes through the name of a choice", async () => {
    const choices = { id: "q1", question: "Ship it?", isOther: true, options: [{ label: "Yes" }, { label: "No" }] };
    const request = pending("r1", { questions: [choices] }, { kind: "user-input" });
    await show(request);
    const field = card()?.querySelector<HTMLInputElement>('input[type="text"]');
    const type = (value: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, value);
        field?.dispatchEvent(new Event("input", { bubbles: true }));
      });
    await type("Yes");
    expect(field?.value).toBe("Yes");
    expect(card()?.querySelector(".is-picked")).toBeNull();
    await type("Yes please");
    await click("Send answer");
    expect(request.onAnswer).toHaveBeenCalledWith({ q1: "Yes please" });
  });
});
