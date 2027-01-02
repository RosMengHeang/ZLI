// @vitest-environment jsdom

import type { ThreadActivityTodo, ThreadQueuedMessage } from "@zli-v2/contracts";
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { WorkCard } from "./WorkCard.js";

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
});

const todos = [
  { text: "Read the routes", status: "completed" },
  { text: "Add the handler", status: "in_progress" },
] as ThreadActivityTodo[];
const allDone = todos.map((todo) => ({ ...todo, status: "completed" })) as ThreadActivityTodo[];

const planOf = (steps = todos, extra = {}) => ({ todos: steps, onDismiss: vi.fn(), ...extra });
const queueOf = (...texts: string[]) => ({
  messages: texts.map((text, index) => ({ queueId: `q${index}`, threadId: "t1", text })) as ThreadQueuedMessage[],
  canSteer: true,
  note: "Sent in order after Codex's current turn",
  waiting: false,
  onSteer: vi.fn(),
  onRemove: vi.fn(),
});

const show = (props: Partial<ComponentProps<typeof WorkCard>>) =>
  act(async () => root.render(<WorkCard displayName="Codex" working {...props} />));
const button = (name: string | RegExp) =>
  [...container.querySelectorAll("button")].find((entry) => {
    const label = entry.getAttribute("aria-label") ?? entry.textContent?.trim() ?? "";
    return typeof name === "string" ? label === name : name.test(label);
  });
const click = (name: string | RegExp) => act(async () => button(name)?.click());
const selectedTab = () => container.querySelector('[role="tab"][aria-selected="true"]')?.getAttribute("aria-label");
const queued = () => [...container.querySelectorAll(".chat-queue-text")].map((entry) => entry.textContent);

describe("a plan on its own", () => {
  it("shows the steps and, while the plan waits, its go-ahead in the same card", async () => {
    const approval = { canSwitch: true, onApprove: vi.fn(), onChange: vi.fn() };
    await show({ working: false, plan: planOf(todos, { approval }) });
    expect(container.querySelectorAll("section")).toHaveLength(1);
    expect(container.querySelector('[role="tab"]')).toBeNull();
    expect(container.textContent).toContain("Add the handler");
    expect(button("Hide the plan")).toBeUndefined();
    await click("Approve plan");
    await click("Change plan");
    expect(approval.onApprove).toHaveBeenCalledOnce();
    expect(approval.onChange).toHaveBeenCalledOnce();
  });

  it("is only the go-ahead when the plan has no steps of its own", async () => {
    const approval = { canSwitch: false, onApprove: vi.fn(), onChange: vi.fn() };
    await show({ working: false, plan: planOf([], { approval }) });
    expect(container.querySelector(".work-card.is-approval")).not.toBeNull();
    expect(button("Approve plan")).toBeDefined();
    expect(container.querySelector(".plan-card-list")).toBeNull();
  });

  it("can be hidden once the turn is over and nothing waits", async () => {
    const plan = planOf();
    await show({ plan });
    expect(button("Hide the plan")).toBeUndefined();
    await show({ working: false, plan });
    await click("Hide the plan");
    expect(plan.onDismiss).toHaveBeenCalledOnce();
  });

  it("shows one segment for each step, and shares them out in a long plan", async () => {
    const segments = () =>
      [...container.querySelectorAll(".work-card-segments > span")].map((entry) => entry.className);
    await show({ plan: planOf() });
    expect(segments()).toEqual(["is-filled", "is-now"]);
    const long = Array.from({ length: 40 }, (_, index) => ({
      text: `Step ${index}`,
      status: index < 20 ? "completed" : index === 20 ? "in_progress" : "pending",
    })) as ThreadActivityTodo[];
    await show({ plan: planOf(long) });
    expect(segments()).toHaveLength(16);
    expect(segments().filter((name) => name === "is-filled")).toHaveLength(8);
  });

  it("folds to one line that names the step in hand, and by itself once every step is done", async () => {
    await show({ plan: planOf() });
    await click(/^Plan/u);
    expect(container.querySelector(".plan-step")).toBeNull();
    expect(container.textContent).toContain("Add the handler");
    await click(/^Plan/u);
    expect(container.querySelectorAll(".plan-step")).toHaveLength(2);
    await show({ plan: planOf(allDone) });
    expect(container.textContent).toContain("Plan done");
    expect(container.querySelector(".plan-step")).toBeNull();
  });
});

describe("a plan and a queue", () => {
  it("are two tabs of one card that opens on the plan", async () => {
    const queue = queueOf("Update the docs", "Bump the version");
    await show({ plan: planOf(), queue });
    expect(container.querySelectorAll("section")).toHaveLength(1);
    expect(selectedTab()).toBe("Plan, 1 of 2 done");
    expect(queued()).toEqual([]);
    await click("Up next, 2 queued messages");
    expect(queued()).toEqual(["Update the docs", "Bump the version"]);
    expect(container.querySelector('[role="tabpanel"]')?.textContent).toContain("Sent in order after");
    await click("Send now: Bump the version");
    expect(queue.onSteer).toHaveBeenCalledWith("q1");
    await click("Remove from queue: Update the docs");
    expect(queue.onRemove).toHaveBeenCalledWith("q0");
  });

  it("move between tabs with the arrow keys", async () => {
    await show({ plan: planOf(), queue: queueOf("Update the docs") });
    button(/^Plan/u)?.focus();
    await act(async () =>
      document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })),
    );
    expect(selectedTab()).toBe("Up next, 1 queued message");
    expect(document.activeElement).toBe(button(/^Up next/u));
  });

  it("goes back to one list without tabs when the other empties", async () => {
    await show({ plan: planOf(), queue: queueOf("Update the docs") });
    await click(/^Up next/u);
    await show({ plan: planOf(), queue: queueOf() });
    expect(container.querySelector('[role="tab"]')).toBeNull();
    expect(container.querySelectorAll(".plan-step")).toHaveLength(2);
    await show({ queue: queueOf("Update the docs") });
    expect(container.querySelector("section")?.getAttribute("aria-label")).toBe("Queued messages");
    expect(queued()).toEqual(["Update the docs"]);
  });

  it("opens the queue once the plan is done", async () => {
    await show({ plan: planOf(), queue: queueOf("Update the docs") });
    await show({ plan: planOf(allDone), queue: queueOf("Update the docs") });
    expect(selectedTab()).toBe("Up next, 1 queued message");
    expect(queued()).toEqual(["Update the docs"]);
  });

  it("folds both into one line, keeps the keyboard there, and stays folded while messages are added", async () => {
    await show({ plan: planOf(), queue: queueOf("Update the docs") });
    await click("Fold the plan and queue");
    expect(container.querySelector('[role="tab"]')).toBeNull();
    expect(document.activeElement?.classList.contains("work-card-fold")).toBe(true);
    await show({ plan: planOf(allDone), queue: queueOf("Update the docs", "Bump the version") });
    expect(queued()).toEqual([]);
    expect(container.textContent).toContain("2 queued messages");
  });
});
