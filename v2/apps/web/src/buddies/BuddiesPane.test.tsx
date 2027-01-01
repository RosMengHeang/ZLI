// @vitest-environment jsdom

import {
  type BuddyProjection,
  FULL_ACCESS_WARNING,
  type RuntimeProjection,
  type TaskProjection,
} from "@zli-v2/contracts";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readDraft } from "../chat/drafts.js";
import { cleanupRuntimeRenders, renderWithRuntime, typeInto } from "../review/testRuntime.js";
import { DEFAULT_SETTINGS, readAppSettings, updateAppSettings } from "../settings/appSettings.js";
import { BuddiesPane } from "./BuddiesPane.js";
import { buddyTranscript } from "./BuddyChat.js";
import { useTeammatesToBuddies } from "./buddyStartup.js";
import { NewBuddyDialog } from "./NewBuddyDialog.js";
import { SidebarBuddies } from "./SidebarBuddies.js";
import { exportBuddy } from "./team.js";
import { buttonNamed, typeInput } from "./testDom.js";

afterEach(async () => {
  await cleanupRuntimeRenders();
});

const at = "2026-11-15T09:00:00.000Z";
const buddy = (buddyId: string, name: string, order: number, role: "primary" | "buddy" = "buddy"): BuddyProjection => ({
  buddyId,
  name,
  color: "jade",
  role,
  order,
  engine: { mode: "auto" },
  permissionMode: "full-access",
  maxActiveJobs: 2,
  handoffs: [],
  memory: [],
  pendingMemory: [],
  createdAt: at,
  updatedAt: at,
});
const task = (extra: Partial<TaskProjection>): TaskProjection => ({
  taskId: "t1",
  buddyId: "b2",
  projectId: "p1",
  kind: "job",
  goal: "Fix the flaky checkout test",
  origin: { kind: "chat" },
  picks: [],
  handoffDepth: 0,
  status: "working",
  questions: [],
  revisions: [],
  reviews: [],
  createdAt: at,
  updatedAt: at,
  ...extra,
});

function projection(overrides: Partial<RuntimeProjection> = {}): RuntimeProjection {
  return {
    environment: {
      environmentId: "00000000-0000-4000-8000-000000000001",
      label: "Local",
      protocolVersion: 1,
      capabilities: {},
    },
    projects: [{ projectId: "p1", path: "/work/web", name: "web" }],
    worktrees: [],
    threads: [],
    terminals: [],
    browserTabs: [],
    attention: [],
    lastSequence: 1,
    ...overrides,
  } as unknown as RuntimeProjection;
}

const accept = () => ({ result: {} });

async function render(state: RuntimeProjection, selectedId?: string) {
  const handlers = { onSelect: vi.fn(), onOpenThread: vi.fn(), onOpenPullRequest: vi.fn() };
  const commands = await renderWithRuntime(
    <BuddiesPane projection={state} selectedId={selectedId} projectId="p1" {...handlers} />,
    accept,
  );
  return { commands, ...handlers };
}

const sent = (commands: Record<string, unknown>[]) => commands.map((entry) => entry.type as string);

describe("BuddiesPane", () => {
  it("starts the team with a Primary, a Builder and a Tester who checks the Builder's work", async () => {
    const { commands } = await render(projection());
    await act(async () => buttonNamed("Start with these three").click());
    expect(sent(commands)).toEqual(["buddy.create", "buddy.create", "buddy.create", "buddy.handoff.set"]);
    const names = commands.slice(0, 3).map((entry) => (entry as { buddy: { name: string } }).buddy.name);
    expect(names).toEqual(["Primary", "Builder", "Tester"]);
    expect(commands.slice(0, 3)).toMatchObject(Array(3).fill({ buddy: { permissionMode: "supervised" } }));
  });

  it("offers to give every buddy on Ask first full access, once", async () => {
    window.localStorage.clear();
    const askFirst = (id: string, name: string, order: number) => ({
      ...buddy(id, name, order),
      permissionMode: "supervised" as const,
    });
    const state = projection({
      buddies: [
        askFirst("b2", "Builder", 1),
        askFirst("b3", "Tester", 2),
        { ...buddy("b4", "Reviewer", 3), permissionMode: "read-only" },
      ],
    });
    const { commands } = await render(state, "b2");
    const offer = () => document.querySelector(".access-offer");
    expect(offer()?.textContent).toContain("Builder and Tester stop to ask you");
    expect(offer()?.textContent).toContain(FULL_ACCESS_WARNING);
    await act(async () => buttonNamed("Give them all full access").click());
    // A buddy on Read only keeps what the person chose for it.
    expect(commands).toEqual(
      ["b2", "b3"].map((buddyId) => ({
        type: "buddy.update",
        buddyId,
        changes: { permissionMode: "full-access" },
      })),
    );
    expect(offer()).toBeNull();
    await cleanupRuntimeRenders();
    await render(state, "b2");
    expect(offer()).toBeNull();
  });

  it("imports a buddy at Ask first at most, and gives it the full access its file asks for only on a yes", async () => {
    window.localStorage.clear();
    const { commands } = await render(projection());
    const input = document.querySelector<HTMLInputElement>(".buddies-file");
    const file = {
      text: async () => JSON.stringify(exportBuddy({ ...buddy("b9", "Nova", 0), permissionMode: "full-access" }, [])),
    };
    Object.defineProperty(input, "files", { value: [file] });
    await act(async () => input?.dispatchEvent(new Event("change", { bubbles: true })));
    const made = commands.find((command) => command.type === "buddy.create") as { buddy: BuddyProjection };
    expect(made.buddy).toMatchObject({ name: "Nova", permissionMode: "supervised" });
    expect(commands.some((command) => command.type === "buddy.update")).toBe(false);
    await act(async () => buttonNamed("Give Nova full access").click());
    const changes = { permissionMode: "full-access" };
    expect(commands.at(-1)).toEqual({ type: "buddy.update", buddyId: made.buddy.buddyId, changes });
  });

  it("does not offer full access again after it was closed, and changes nothing", async () => {
    window.localStorage.clear();
    const state = projection({ buddies: [{ ...buddy("b2", "Builder", 1), permissionMode: "supervised" }] });
    const { commands } = await render(state, "b2");
    await act(async () => buttonNamed("Keep Ask first and close").click());
    await cleanupRuntimeRenders();
    await render(state, "b2");
    expect(document.querySelector(".access-offer")).toBeNull();
    expect(commands).toEqual([]);
  });

  it("lists the team in its set order with each buddy's sentence, and shows what needs you", async () => {
    const state = projection({
      buddies: [
        { ...buddy("b2", "Builder", 1), lastLine: { text: "Working on fix the flaky checkout test", at } },
        buddy("b1", "Primary", 0, "primary"),
        buddy("b3", "Tester", 2),
      ],
      tasks: [
        task({
          status: "needs_you",
          questions: [{ questionId: "q1", text: "Which API version?", options: ["v1", "v2"], askedAt: at }],
        }),
      ],
    });
    const { commands } = await render(state, "b2");
    const rows = [...document.querySelectorAll(".buddies-row-name")].map((row) => row.firstChild?.textContent);
    expect(rows).toEqual(["Primary", "Builder", "Tester"]);
    expect(document.body.textContent).toContain("Working on fix the flaky checkout test");
    expect(document.body.textContent).toContain("Which API version?");
    await act(async () => buttonNamed("v2").click());
    expect(commands.at(-1)).toEqual({
      type: "task.question.answer",
      taskId: "t1",
      questionId: "q1",
      answer: "v2",
    });
  });

  it("shows how far each job is, and why one waits", async () => {
    const fromChat = { kind: "buddy" as const, threadId: "chat" };
    const state = projection({
      buddies: [buddy("b2", "Builder", 0)],
      tasks: [
        task({ goal: "Fix the login page", tries: [{ note: "Run the tests.", at }] }),
        task({ taskId: "t2", goal: "Fix the cart", waitsUntil: "2099-01-01T10:00:00.000Z" }),
        task({ taskId: "t3", goal: "Fix the footer", status: "queued", origin: fromChat }),
      ],
    });
    await render(state, "b2");
    const live = [...document.querySelectorAll(".buddy-chat-live")].map((row) => row.textContent);
    expect(live[0]).toContain("Working · Try 2 of 8");
    expect(live[0]).toContain("Fix the login page");
    expect(live[1]).toContain("Waits for the usage limit · Until Thu, Jan 1");
    expect(document.body.textContent).toContain("Waiting to start a job: Fix the footer");
  });

  it("sends a job that ran out of tries on with one press", async () => {
    const state = projection({
      buddies: [buddy("b2", "Builder", 0)],
      tasks: [task({ status: "needs_you", threadId: "th1", needs: { kind: "stuck", text: "I tried 8 times." } })],
    });
    const { commands } = await render(state, "b2");
    expect(document.body.textContent).toContain("I tried 8 times.");
    const button = document.querySelector<HTMLButtonElement>('[aria-label="Keep going: Fix the flaky checkout test"]');
    await act(async () => button?.click());
    expect(commands.at(-1)).toEqual({ type: "task.revise", taskId: "t1", note: "Keep going" });
  });

  it("does not offer to keep going while the job waits for an answer", async () => {
    const state = projection({
      buddies: [buddy("b2", "Builder", 0)],
      tasks: [
        task({
          status: "needs_you",
          needs: { kind: "question", text: "May I do this next" },
          questions: [{ questionId: "q1", text: "May I do this next?\n\nPush it to main.", askedAt: at }],
        }),
      ],
    });
    await render(state, "b2");
    expect(document.querySelector('[aria-label^="Keep going"]')).toBeNull();
    // What it wants to do is all there, not only its first sentence.
    expect(document.body.textContent).toContain("Push it to main.");
  });

  it("sends a message to the buddy's chat, which decides whether it is a job", async () => {
    const state = projection({ buddies: [buddy("b2", "Builder", 0)] });
    const { commands } = await render(state, "b2");
    expect(document.body.textContent).toContain("Ask me anything, or have me do it");
    const box = document.querySelector<HTMLTextAreaElement>('[aria-label="Message Builder"]');
    if (!box) throw new Error("No message box");
    await typeInto(box, "hello");
    await act(async () => buttonNamed("Send").click());
    expect(commands.at(-1)).toMatchObject({ type: "buddy.chat.send", buddyId: "b2", text: "hello" });
    expect(document.activeElement).toBe(box);
  });

  it("sends once when Enter is pressed twice before the first send lands, and keeps the draft per buddy", async () => {
    const state = projection({ buddies: [buddy("b2", "Builder", 0)] });
    const { commands } = await render(state, "b2");
    const box = document.querySelector<HTMLTextAreaElement>('[aria-label="Message Builder"]');
    if (!box) throw new Error("No message box");
    await typeInto(box, "fix the login");
    await act(async () => {
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(commands.filter((entry) => entry.type === "buddy.chat.send")).toHaveLength(1);
    expect(readDraft("buddy:b2")).toBe("");
  });

  it("shows the conversation, and a dots bubble while the buddy thinks", () => {
    const state = projection({
      buddies: [{ ...buddy("b2", "Builder", 0), chatThreadId: "chat-1" }],
      buddyMessages: [
        { messageId: "m1", buddyId: "b2", role: "you", text: "hi", at },
        { messageId: "m2", buddyId: "b2", role: "buddy", text: "Hey! What's up?", at },
        { messageId: "m3", buddyId: "b2", role: "you", text: "fix the login", at: new Date().toISOString() },
      ],
    });
    const items = buddyTranscript(state.buddies?.[0] as BuddyProjection, state);
    expect(items.map((item) => item.kind)).toEqual(["you", "say", "you", "thinking"]);
  });

  it("shows a teammate's message as theirs, not yours", () => {
    const state = projection({
      buddies: [buddy("b1", "Primary", 0), buddy("b2", "Builder", 1)],
      buddyMessages: [
        { messageId: "m1", buddyId: "b1", role: "you", text: "How was your day?", at, from: "b2" },
        { messageId: "m2", buddyId: "b1", role: "buddy", text: "Good, yours?", at },
        { messageId: "m3", buddyId: "b1", role: "buddy", text: "Can you check the tests?", at, to: "b2" },
        { messageId: "m4", buddyId: "b1", role: "buddy", text: "On it.", at, from: "b2" },
      ],
    });
    const items = buddyTranscript(state.buddies?.[0] as BuddyProjection, state);
    expect(
      items.map((item) => [item.kind, "way" in item ? item.way : "", "who" in item ? item.who?.name : ""]),
    ).toEqual([
      ["teammate", "asked", "Builder"],
      ["say", "", ""],
      ["teammate", "sent", "Builder"],
      ["teammate", "replied", "Builder"],
    ]);
  });

  it("offers to send a message again when the buddy could not answer it", async () => {
    const state = projection({
      buddies: [{ ...buddy("b2", "Builder", 0), chatThreadId: "chat-1" }],
      buddyMessages: [
        { messageId: "m1", buddyId: "b2", role: "you", text: "explain the build", at },
        {
          messageId: "m2",
          buddyId: "b2",
          role: "buddy",
          text: "Something went wrong: it crashed.",
          at,
          unanswered: true,
        },
      ],
    });
    const items = buddyTranscript(state.buddies?.[0] as BuddyProjection, state);
    expect(items.at(-1)).toMatchObject({ kind: "say", resend: "explain the build" });
    const { commands } = await render(state, "b2");
    await act(async () => buttonNamed("Send again").click());
    expect(commands.at(-1)).toMatchObject({ type: "buddy.chat.send", buddyId: "b2", text: "explain the build" });
  });

  it("stops a reply: drops the message even when it does not show as queued yet, interrupts the agent, and says so", async () => {
    const state = projection({
      buddies: [{ ...buddy("b2", "Builder", 0), chatThreadId: "chat-1" }],
      threads: [{ threadId: "chat-1", worktreeId: "w1", provider: "claude-code", status: "working", capabilities: {} }],
      buddyMessages: [
        { messageId: "m1", buddyId: "b2", role: "you", text: "message Primary", at: new Date().toISOString() },
      ],
    } as Partial<RuntimeProjection>);
    const { commands } = await render(state, "b2");
    await act(async () => buttonNamed("Stop Builder").click());
    expect(commands.slice(-3)).toMatchObject([
      { type: "thread.queue.remove", threadId: "chat-1", queueId: "buddy-chat:m1" },
      { type: "thread.interrupt", threadId: "chat-1" },
      { type: "buddy.chat.reply", buddyId: "b2", text: "Stopped." },
    ]);
  });

  it("shows a result card with the setup and its reason, and sends a revision", async () => {
    const state = projection({
      buddies: [buddy("b2", "Builder", 0)],
      tasks: [
        task({
          status: "ready",
          threadId: "th1",
          startedAt: at,
          branch: "builder/x",
          pick: {
            provider: "claude-code",
            model: "claude-sonnet-5-5",
            permissionMode: "full-access",
            reason: "Medium tests; claude-sonnet-5-5 fits",
            source: "auto",
            at,
          },
          result: {
            summary: "Made the test wait for the cart.",
            proof: "checked",
            ran: [{ command: "pnpm test", passed: true }],
            files: 2,
            insertions: 10,
            deletions: 3,
            screenshots: [],
            durationMs: 120_000,
            overlaps: [],
          },
        }),
      ],
    });
    const { commands, onOpenPullRequest } = await render(state, "b2");
    // The job reads as a conversation: what you asked, then the buddy's reply with its result card.
    expect(document.querySelector(".buddy-chat-you")?.textContent).toBe("Fix the flaky checkout test");
    expect(document.querySelector(".buddy-chat-card .job-card")).not.toBeNull();
    expect(document.body.textContent).toContain("Medium tests; claude-sonnet-5-5 fits");
    expect(document.body.textContent).toContain("2 files · +10 −3 · 2 min");
    expect(document.body.textContent).toContain("Checked: pnpm test passed");
    await act(async () => buttonNamed("Open PR").click());
    expect(onOpenPullRequest).toHaveBeenCalledWith("th1");
    await act(async () => buttonNamed("Revise").click());
    const input = document.querySelector<HTMLInputElement>('[aria-label="What to change"]');
    if (!input) throw new Error("No revise box");
    await typeInput(input, "Use the shared helper");
    await act(async () => buttonNamed("Send").click());
    expect(commands.at(-1)).toEqual({ type: "task.revise", taskId: "t1", note: "Use the shared helper" });
  });

  it("hides the details from the name tag, and renames the buddy from its name", async () => {
    const { commands } = await render(projection({ buddies: [buddy("b2", "Builder", 0)] }), "b2");
    // The details sit beside the chat from the start, and the name tag folds them.
    expect(document.querySelector('aside[aria-label="About Builder"]')?.classList.contains("is-open")).toBe(true);
    // There is no separate button for them.
    expect(document.querySelector(".buddy-view-open")).toBeNull();
    await act(async () => buttonNamed("Rename Builder").click());
    const box = document.querySelector<HTMLInputElement>(".buddy-info-name-input");
    if (!box) throw new Error("No name box");
    await typeInput(box, "Nova");
    await act(async () => box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(commands.at(-1)).toEqual({ type: "buddy.update", buddyId: "b2", changes: { name: "Nova" } });
    const tag = document.querySelector<HTMLButtonElement>(".buddy-view-tag");
    await act(async () => tag?.click());
    const aside = document.querySelector('aside[aria-label="About Builder"]');
    expect(aside?.classList.contains("is-open")).toBe(false);
    expect(aside?.getAttribute("aria-hidden")).toBe("true");
    expect(tag?.getAttribute("aria-expanded")).toBe("false");
  });

  it("asks before keeping a lesson, and pauses everything with one button", async () => {
    const state = projection({
      buddies: [
        {
          ...buddy("b2", "Builder", 0),
          pendingMemory: [{ noteId: "n1", text: "Run pnpm verify before finishing", source: "lookback", at }],
        },
      ],
    });
    const { commands } = await render(state, "b2");
    // The profile sits beside the chat.
    expect(document.querySelector('aside[aria-label="About Builder"].is-open')).not.toBeNull();
    // New lessons wait in its library.
    await act(async () => buttonNamed("Library").click());
    await act(async () => buttonNamed("Keep").click());
    expect(commands.at(-1)).toEqual({ type: "buddy.memory.accept", buddyId: "b2", noteId: "n1" });
    await cleanupRuntimeRenders();
    const home = await render(state);
    // Pausing lives in Team settings, behind the gear on the list.
    await act(async () => buttonNamed("Team settings").click());
    await act(async () => buttonNamed("Pause all").click());
    expect(home.commands.at(-1)).toEqual({ type: "buddies.pause" });
  });
});

describe("Library", () => {
  it("shows what a buddy learned by where it came from, and its playbooks, each one removable", async () => {
    const state = projection({
      buddies: [
        {
          ...buddy("b2", "Builder", 0),
          memory: [
            { noteId: "n1", text: "Prefers small PRs.", source: "you", at },
            { noteId: "n2", text: "Tests need Docker running.", source: "lesson", projectId: "p1", at },
          ],
          playbooks: [
            {
              playbookId: "pb1",
              projectId: "p1",
              title: "Add an API route",
              steps: ["Add src/api/x.ts", "Run pnpm test"],
              at,
            },
          ],
        },
      ],
    });
    const { commands } = await render(state, "b2");
    await act(async () => buttonNamed("Library").click());
    const metas = [...document.querySelectorAll(".blib-item-meta")].map((node) => node.textContent);
    expect(metas[0]).toContain("Learned on a job");
    expect(metas[1]).toContain("From you");
    // The tab only reads; no text box until Add opens one.
    expect(document.querySelector(".blib input, .blib textarea")).toBeNull();
    expect(document.querySelector(".blib-item ol")?.textContent).toBe("Add src/api/x.tsRun pnpm test");
    await act(async () => buttonNamed("Delete Add an API route").click());
    expect(commands.at(-1)).toEqual({ type: "buddy.playbook.remove", buddyId: "b2", playbookId: "pb1" });
  });
});

describe("useTeammatesToBuddies", () => {
  it("turns saved teammates into buddies once, skipping a name the team already has", async () => {
    updateAppSettings((settings) => ({
      ...settings,
      teammates: [
        { id: "t1", name: "Nova", buddy: "rose", provider: "codex", model: "gpt-5", instructions: "Be brief." },
        { id: "t2", name: "Builder", buddy: "sky", provider: "claude-code" },
        { id: "t3", name: "Vera", buddy: "sky", provider: "codex", permissionMode: "supervised" },
      ],
    }));
    function Mover({ state }: { state: RuntimeProjection }) {
      useTeammatesToBuddies(state);
      return null;
    }
    const commands = await renderWithRuntime(
      <Mover state={projection({ buddies: [buddy("b2", "Builder", 0)] })} />,
      accept,
    );
    expect(commands.filter((command) => command.type === "buddy.create")).toMatchObject([
      {
        buddy: {
          name: "Nova",
          color: "rose",
          engine: { mode: "locked", provider: "codex", model: "gpt-5" },
          instructions: "Be brief.",
          // "Same as the chat" never said yes to full access.
          permissionMode: "supervised",
        },
      },
      // What the person saved for a teammate stays.
      { buddy: { name: "Vera", permissionMode: "supervised" } },
    ]);
    expect(readAppSettings().teammates).toEqual([]);
    updateAppSettings(() => structuredClone(DEFAULT_SETTINGS));
  });
});

describe("NewBuddyDialog", () => {
  it("keeps the access the person picks, and warns only about full access", async () => {
    const commands = await renderWithRuntime(
      <NewBuddyDialog projection={projection()} onClose={vi.fn()} onCreated={vi.fn()} />,
      accept,
    );
    // Ask first unless the person picks something else.
    expect(buttonNamed("Ask first").getAttribute("aria-pressed")).toBe("true");
    expect(document.body.textContent).not.toContain(FULL_ACCESS_WARNING);
    await typeInput(document.querySelector('[placeholder="Such as Nova"]') as HTMLInputElement, "Nova");
    await act(async () => buttonNamed("Full access").click());
    expect(document.body.textContent).toContain(FULL_ACCESS_WARNING);
    await act(async () => buttonNamed("Create").click());
    expect(commands[0]).toMatchObject({ type: "buddy.create", buddy: { permissionMode: "full-access" } });
  });
});

describe("SidebarBuddies", () => {
  it("is one menu line that opens the Buddies page, with a count when someone needs you", async () => {
    const onOpen = vi.fn();
    await renderWithRuntime(
      <SidebarBuddies
        projection={projection({ buddies: [buddy("b2", "Builder", 0)], tasks: [task({ status: "needs_you" })] })}
        onOpen={onOpen}
      />,
      accept,
    );
    const team = document.querySelector<HTMLButtonElement>(".sidebar-team");
    expect(team?.textContent).toBe("BuddiesBeta1");
    expect(team?.querySelector(".sidebar-nav-badge.is-needs")?.textContent).toBe("1");
    // No faces, buttons or roster on the line: the team lives on the Buddies page.
    expect(document.querySelectorAll(".sidebar-team .buddy-avatar, .sidebar-buddy, .btn")).toHaveLength(0);
    await act(async () => team?.click());
    expect(onOpen).toHaveBeenLastCalledWith();
  });
});

describe("BuddyList", () => {
  it("opens a buddy's chat from its row", async () => {
    const { onSelect } = await render(projection({ buddies: [buddy("b2", "Builder", 0)] }));
    const row = [...document.querySelectorAll<HTMLButtonElement>(".buddy-list-row")].find((entry) =>
      entry.textContent?.includes("Builder"),
    );
    await act(async () => row?.click());
    expect(onSelect).toHaveBeenLastCalledWith("b2");
  });

  it("makes a buddy from the + with a name, model and access, then asks in its chat what it is for", async () => {
    const { commands, onSelect } = await render(projection({ buddies: [buddy("b2", "Builder", 0)] }));
    await act(async () => buttonNamed("Add a buddy").click());
    const name = document.querySelector<HTMLInputElement>(".new-buddy input");
    if (!name) throw new Error("No name box");
    await typeInput(name, "Nova");
    await act(async () => buttonNamed("rose").click());
    await act(async () => buttonNamed("Create").click());
    const made = commands.find((command) => command.type === "buddy.create") as { buddy: Record<string, unknown> };
    expect(made.buddy).toMatchObject({
      name: "Nova",
      color: "rose",
      permissionMode: "supervised",
      role: "buddy",
      engine: { mode: "auto", quality: "balanced" },
    });
    expect(made.buddy.instructions).toBeUndefined();
    expect(commands.at(-1)).toMatchObject({
      type: "buddy.chat.reply",
      buddyId: made.buddy.buddyId,
      asks: "focus",
      text: expect.stringContaining("What do you want me to work on?"),
    });
    expect(onSelect).toHaveBeenCalledWith(made.buddy.buddyId);
  });

  it("will not make a buddy without a name", async () => {
    const { commands } = await render(projection({ buddies: [buddy("b2", "Builder", 0)] }));
    await act(async () => buttonNamed("Add a buddy").click());
    await act(async () => buttonNamed("Create").click());
    expect(commands.some((command) => command.type === "buddy.create")).toBe(false);
    expect(document.querySelector(".new-buddy [role=alert]")?.textContent).toBe("Give it a name.");
  });

  it("keeps a focus picked under the buddy's question, and confirms in its chat", async () => {
    const state = projection({
      buddies: [buddy("b2", "Builder", 0), buddy("b3", "Nova", 1)],
      buddyMessages: [
        {
          messageId: "m1",
          buddyId: "b3",
          role: "buddy",
          text: "Hi, I'm Nova. What do you want me to work on?",
          at,
          asks: "focus",
        },
      ],
    });
    const { commands } = await render(state, "b3");
    const answers = document.querySelector(".buddy-focus-answers");
    const reviews = [...(answers?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(
      (entry) => entry.textContent === "Reviews",
    );
    await act(async () => reviews?.click());
    expect(commands.at(-2)).toMatchObject({
      type: "buddy.update",
      buddyId: "b3",
      changes: { title: "Reviews", instructions: expect.stringContaining("Read the diff") },
    });
    expect(commands.at(-1)).toMatchObject({
      type: "buddy.chat.reply",
      buddyId: "b3",
      text: expect.stringContaining("Got it"),
    });
  });

  it("keeps its settings to one list of pickers, with no text box in the tab", async () => {
    const { commands } = await render(
      projection({
        buddies: [
          {
            ...buddy("b2", "Builder", 0),
            instructions: "Read the diff before anything else.",
            rules: { alone: ["Run the tests"], ask: [], never: ["Push to main"] },
          },
        ],
      }),
      "b2",
    );
    await act(async () => buttonNamed("Settings").click());
    expect([...document.querySelectorAll(".bset-row .bset-label")].map((label) => label.textContent)).toEqual([
      "Model",
      "Most it may do",
      "Personality",
      "Weekly budget",
      "Rules",
      "Passes work on",
    ]);
    expect(document.querySelector(".bset input, .bset textarea")).toBeNull();
    expect(document.querySelector(".bset-row.is-link")?.textContent).toContain("1 on its own, 1 never");
    expect(document.querySelector(".bset-here-text")?.textContent).toContain("Read the diff");
    await act(async () => document.querySelector<HTMLButtonElement>(".bset-row.is-link")?.click());
    const rules = document.querySelector('[role="dialog"][aria-label="Rules"]');
    expect(rules?.querySelector(".rule-group")).not.toBeNull();
    await act(async () =>
      [...(rules?.querySelectorAll("button") ?? [])].find((b) => b.textContent === "Done")?.click(),
    );
    // A budget is one pick.
    await act(async () => buttonNamed("Weekly budget: No limit").click());
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((entry) =>
      entry.textContent?.startsWith("$25"),
    );
    await act(async () => option?.click());
    expect(commands.at(-1)).toEqual({ type: "buddy.update", buddyId: "b2", changes: { budgetUsd: 25 } });
  });

  it("removes a buddy from its settings with the trash button, after asking", async () => {
    const { commands, onSelect } = await render(projection({ buddies: [buddy("b2", "Builder", 0)] }), "b2");
    await act(async () => buttonNamed("Settings").click());
    await act(async () => buttonNamed("Remove Builder").click());
    expect(commands.some((command) => command.type === "buddy.archive")).toBe(false);
    const confirm = [...document.querySelectorAll<HTMLButtonElement>(".bset-actions button")].find(
      (entry) => entry.textContent?.trim() === "Remove",
    );
    await act(async () => confirm?.click());
    expect(commands.at(-1)).toEqual({ type: "buddy.archive", buddyId: "b2" });
    expect(onSelect).toHaveBeenCalledWith(undefined);
  });

  it("edits what a buddy is here for in a dialog", async () => {
    const { commands } = await render(
      projection({ buddies: [{ ...buddy("b2", "Builder", 0), instructions: "Builds." }] }),
      "b2",
    );
    await act(async () => buttonNamed("Settings").click());
    await act(async () => document.querySelector<HTMLButtonElement>(".bset-here")?.click());
    const box = document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea');
    if (!box) throw new Error("No dialog");
    await typeInput(box, "Writes the docs.");
    await act(async () => buttonNamed("Save").click());
    expect(commands.at(-1)).toEqual({
      type: "buddy.update",
      buddyId: "b2",
      changes: { instructions: "Writes the docs." },
    });
  });

  it("describes a voice in the person's own words, with a sample line", async () => {
    const { commands } = await render(projection({ buddies: [buddy("b2", "Builder", 0)] }), "b2");
    await act(async () => buttonNamed("Settings").click());
    await act(async () => buttonNamed("Personality: Default").click());
    const own = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((entry) =>
      entry.textContent?.startsWith("In your words"),
    );
    await act(async () => own?.click());
    const voice = document.querySelector<HTMLInputElement>('[aria-label="Personality in your words"]');
    const sample = document.querySelector<HTMLInputElement>('[aria-label="Sample reply, optional"]');
    if (!voice || !sample) throw new Error("No voice dialog");
    await typeInput(voice, "patient and a bit nerdy");
    await typeInput(sample, "Fixed. It was the cache.");
    await act(async () => buttonNamed("Save").click());
    expect(commands.at(-1)).toEqual({
      type: "buddy.update",
      buddyId: "b2",
      changes: { personality: "patient and a bit nerdy", sampleReply: "Fixed. It was the cache." },
    });
  });

  it("reopens a voice in the person's own words when it is picked again", async () => {
    await render(
      projection({ buddies: [{ ...buddy("b2", "Builder", 0), personality: "patient and a bit nerdy" }] }),
      "b2",
    );
    await act(async () => buttonNamed("Settings").click());
    await act(async () => buttonNamed("Personality: patient and a bit nerdy").click());
    const own = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((entry) =>
      entry.textContent?.startsWith("patient and a bit nerdy"),
    );
    await act(async () => own?.click());
    const voice = document.querySelector<HTMLInputElement>('[aria-label="Personality in your words"]');
    expect(voice?.value).toBe("patient and a bit nerdy");
  });

  it("moves a buddy one place down when dropped on the row below it", async () => {
    const { commands } = await render(
      projection({
        buddies: [buddy("b1", "Primary", 0, "primary"), buddy("b2", "Builder", 1), buddy("b3", "Tester", 2)],
      }),
    );
    const item = (name: string) =>
      [...document.querySelectorAll<HTMLElement>(".buddies-row")].find((entry) => entry.textContent?.includes(name));
    await act(async () => {
      item("Builder")?.dispatchEvent(new Event("dragstart", { bubbles: true }));
    });
    await act(async () => {
      item("Tester")?.dispatchEvent(new Event("drop", { bubbles: true }));
    });
    expect(commands.at(-1)).toEqual({ type: "buddy.reorder", buddyIds: ["b1", "b3", "b2"] });
  });

  it("moves a buddy down from its menu, without dragging", async () => {
    const { commands } = await render(
      projection({
        buddies: [buddy("b1", "Primary", 0, "primary"), buddy("b2", "Builder", 1), buddy("b3", "Tester", 2)],
      }),
    );
    const row = [...document.querySelectorAll<HTMLElement>(".buddy-list-row")].find((entry) =>
      entry.textContent?.includes("Builder"),
    );
    await act(async () => {
      row?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 20, clientY: 40 }));
    });
    await act(async () => buttonNamed("Move down").click());
    expect(commands.at(-1)).toEqual({ type: "buddy.reorder", buddyIds: ["b1", "b3", "b2"] });
  });

  it("removes a buddy from its right-click menu after asking", async () => {
    const { commands, onSelect } = await render(
      projection({ buddies: [buddy("b2", "Builder", 0), buddy("b3", "Tester", 1)] }),
      "b3",
    );
    const row = [...document.querySelectorAll<HTMLElement>(".buddy-list-row")].find((entry) =>
      entry.textContent?.includes("Tester"),
    );
    await act(async () => {
      row?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 20, clientY: 40 }));
    });
    await act(async () => buttonNamed("Remove Tester").click());
    expect(commands.some((command) => command.type === "buddy.archive")).toBe(false);
    await act(async () => buttonNamed("Remove").click());
    expect(commands.at(-1)).toEqual({ type: "buddy.archive", buddyId: "b3" });
    expect(onSelect).toHaveBeenCalledWith(undefined);
  });
});

describe("buddyTranscript", () => {
  it("puts handoffs, reviews and routines in the same timeline as the conversation", () => {
    const state = projection({
      buddies: [buddy("b2", "Builder", 0), buddy("b3", "Tester", 1)],
      routines: [
        {
          routineId: "r1",
          buddyId: "b2",
          projectId: "p1",
          goal: "Run the tests",
          trigger: { kind: "schedule", cron: "0 9 * * 1-5" },
          paused: false,
          failuresInRow: 0,
          seen: [],
          createdAt: "2026-11-15T08:00:00.000Z",
        },
      ],
      tasks: [
        task({ status: "ready", reviews: [{ taskId: "t2", buddyId: "b3", verdict: "ok", notes: [] }] }),
        task({
          taskId: "t2",
          buddyId: "b3",
          kind: "review",
          parentTaskId: "t1",
          round: 1,
          goal: "Check Builder's work",
          createdAt: "2026-11-15T09:05:00.000Z",
        }),
      ],
    });
    const items = buddyTranscript(state.buddies?.[0] as BuddyProjection, state);
    expect(items.map((item) => (item.kind === "event" ? item.text : item.kind))).toEqual([
      "Created routine · Weekdays at 9:00: Run the tests",
      "you",
      "Tester checked it: looks good",
      "reply",
      "Handed to Tester: Check Builder's work",
    ]);
  });
});
