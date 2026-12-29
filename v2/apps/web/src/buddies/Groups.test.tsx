// @vitest-environment jsdom

import type {
  BuddyGroup,
  BuddyMessage,
  BuddyProjection,
  GoalProjection,
  RuntimeProjection,
  TaskProjection,
} from "@zli-v2/contracts";
import { act } from "react";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { cleanupRuntimeRenders, renderWithRuntime, typeInto } from "../review/testRuntime.js";
import { BuddiesPane } from "./BuddiesPane.js";
import { groupChatLines } from "./GroupChat.js";
import { groupPageId } from "./Groups.js";
import { SidebarBuddies } from "./SidebarBuddies.js";
import { teamPageId } from "./TeamView.js";
import { buttonNamed, typeInput } from "./testDom.js";

afterEach(async () => {
  await cleanupRuntimeRenders();
});

const at = "2026-11-30T09:00:00.000Z";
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
const team = [buddy("b1", "Pip", 0, "primary"), buddy("b2", "Builder", 1), buddy("b3", "Tester", 2)];
const checkout: BuddyGroup = {
  groupId: "g1",
  name: "Checkout revamp",
  buddyIds: ["b2", "b3"],
  leadId: "b2",
  projectId: "p1",
  createdAt: at,
  updatedAt: at,
};
const work = (extra: Partial<GoalProjection> = {}): GoalProjection => ({
  goalId: "w1",
  buddyId: "b2",
  text: "Rebuild the payment step",
  projectId: "p1",
  status: "working",
  rounds: 1,
  resumes: 0,
  groupId: "g1",
  team: { phase: "planning", autoStart: false, reviewRounds: 1, buddyIds: ["b2", "b3"], plan: [] },
  createdAt: "2026-11-30T09:05:00.000Z",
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
    projects: [{ projectId: "p1", path: "/work/shop", name: "shop" }],
    worktrees: [],
    threads: [],
    terminals: [],
    browserTabs: [],
    attention: [],
    lastSequence: 1,
    buddies: team,
    ...overrides,
  } as unknown as RuntimeProjection;
}

async function render(state: RuntimeProjection, selectedId?: string) {
  const handlers = { onSelect: vi.fn(), onOpenThread: vi.fn(), onOpenPullRequest: vi.fn() };
  const commands = await renderWithRuntime(
    <BuddiesPane projection={state} selectedId={selectedId} projectId="p1" {...handlers} />,
    () => ({ result: {} }),
  );
  return { commands, ...handlers };
}

describe("Groups", () => {
  it("opens the Primary's chat when there are no groups, and has no team board", async () => {
    await render(projection());
    expect(document.querySelector(".buddy-view-name")?.textContent).toBe("Pip");
    expect(document.body.textContent).not.toContain("Team board");
    expect(document.body.textContent).not.toContain("Team chat");
  });

  it("makes a group from New group with its members, lead and project, then opens it", async () => {
    const { commands, onSelect } = await render(projection());
    await act(async () => buttonNamed("New group").click());
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    // A name and at least one buddy are needed.
    await act(async () => buttonNamed("Create group", dialog).click());
    expect(dialog.textContent).toContain("Name the group.");
    await typeInput(dialog.querySelector("input") as HTMLInputElement, "Checkout revamp");
    await act(async () => buttonNamed("Create group", dialog).click());
    expect(dialog.textContent).toContain("Pick at least one buddy.");
    await act(async () => dialog.querySelector<HTMLButtonElement>('.group-pick-row[aria-pressed="false"]')?.click());
    const rows = [...dialog.querySelectorAll<HTMLButtonElement>(".group-pick-row")];
    await act(async () => rows.find((row) => row.textContent?.includes("Builder"))?.click());
    await act(async () => buttonNamed("Create group", dialog).click());
    const create = commands.find((entry) => entry.type === "buddies.group.create") as
      | { group: { groupId: string; name: string; buddyIds: string[]; leadId: string; projectId?: string } }
      | undefined;
    // The first one picked leads; the only project is where its work goes.
    expect(create?.group).toMatchObject({
      name: "Checkout revamp",
      buddyIds: ["b1", "b2"],
      leadId: "b1",
      projectId: "p1",
    });
    expect(onSelect).toHaveBeenLastCalledWith(groupPageId(create?.group.groupId ?? ""));
  });

  it("pictures a group as its members standing together: up to five, the lead in front, then how many more", async () => {
    const crew = ["b1", "b2", "b3", "b4", "b5", "b6"].map((id, order) => buddy(id, `Buddy ${id}`, order));
    const sizes = [0, 1, 2, 3, 4, 5, 6];
    const buddyGroups = sizes.map((count) => ({
      ...checkout,
      groupId: `g${count}`,
      leadId: "b1",
      buddyIds: crew.slice(0, count).map((member) => member.buddyId),
    }));
    await render(projection({ buddies: crew, buddyGroups }));
    const marks = [...document.querySelectorAll<HTMLElement>(".buddy-list-row .group-mark:not(.is-new)")];
    expect(marks.map((mark) => mark.querySelectorAll(".buddy-avatar").length)).toEqual([0, 1, 2, 3, 4, 5, 5]);
    expect(marks.map((mark) => mark.textContent)).toEqual(["", "", "", "", "", "", "+1"]);
    // Drawn back to front, so the last one covers the others: that is the lead.
    expect(
      marks.slice(1).map((mark) => [...mark.querySelectorAll<HTMLElement>(".group-mark-face")].at(-1)?.dataset.buddy),
    ).toEqual(Array(6).fill("b1"));
    // The square is the same whoever is in it, so rows line up; with nobody it shows an empty outline.
    expect(new Set(marks.map((mark) => mark.style.getPropertyValue("--mark")))).toEqual(new Set(["42px"]));
    expect(marks.map((mark) => mark.querySelector(".group-mark-vacant") !== null).indexOf(false)).toBe(1);
  });

  it("opens the first group when nothing is picked, and sends to its lead unless a member is named", async () => {
    const { commands } = await render(projection({ buddyGroups: [checkout] }));
    expect(document.querySelector(".buddy-view-name")?.textContent).toBe("Checkout revamp");
    const box = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message Checkout revamp"]');
    if (!box) throw new Error("no group box");
    await typeInto(box, "Plan the new payment step");
    expect(document.querySelector(".group-chat-to")?.textContent).toContain("Goes to Builder");
    await typeInto(box, "@Tester check the coupon field");
    expect(document.querySelector(".group-chat-to")?.textContent).toContain("Goes to Tester");
    await act(async () => buttonNamed("Send").click());
    expect(commands.at(-1)).toMatchObject({
      type: "buddies.team.send",
      text: "@Tester check the coupon field",
      groupId: "g1",
    });
  });

  it("attaches picked files and sends their paths with the message, shown as files under it", async () => {
    const path = "C:workcheckout-spec.pdf";
    const file = new File(["%PDF"], "checkout-spec.pdf", { type: "application/pdf" });
    // Only the desktop app can see a picked file's path.
    vi.stubGlobal("zli", { pathForFile: (picked: File) => (picked === file ? path : "") });
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const { commands } = await render(projection({ buddyGroups: [checkout] }), groupPageId("g1"));
    const input = document.querySelector<HTMLInputElement>('.buddy-chat-composer input[type="file"]');
    await act(async () => {
      Object.defineProperty(input, "files", { configurable: true, value: [file] });
      input?.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(document.querySelector('[aria-label="Attachments"]')?.textContent).toContain("checkout-spec.pdf");
    // Files alone can be sent.
    await act(async () => buttonNamed("Send").click());
    const send = commands.at(-1) as { type: string; text: string; groupId: string };
    expect(send).toMatchObject({ type: "buddies.team.send", groupId: "g1" });
    expect(send.text).toContain("Look at these files.");
    expect(send.text).toContain(path);
    expect(document.querySelector('[aria-label="Attachments"]')).toBeNull();
  });

  it("shows the group's chat only, with work it started as a card that opens the team page", async () => {
    const said = (extra: Partial<BuddyMessage> & Pick<BuddyMessage, "messageId" | "buddyId">): BuddyMessage => ({
      role: "you",
      text: "Rebuild the payment step",
      at,
      ...extra,
    });
    const state = projection({
      buddyGroups: [checkout],
      goals: [work()],
      buddyMessages: [
        said({ messageId: "m1:b2", buddyId: "b2", team: "m1", group: "g1" }),
        said({ messageId: "r1", buddyId: "b2", role: "buddy", text: "On it, planning now.", team: "m1" }),
        said({ messageId: "m2:b1", buddyId: "b1", text: "Another room", team: "m2" }),
      ],
    });
    expect(groupChatLines(state, "g1").map((line) => line.kind)).toEqual(["you", "buddy", "work"]);
    const { onSelect } = await render(state, groupPageId("g1"));
    const log = document.querySelector('[role="log"]')?.textContent ?? "";
    expect(log).toContain("On it, planning now.");
    expect(log).not.toContain("Another room");
    const card = document.querySelector<HTMLButtonElement>(".buddy-chat-log .group-work-card");
    expect(card?.textContent).toContain("Rebuild the payment step");
    await act(async () => card?.click());
    expect(onSelect).toHaveBeenLastCalledWith(teamPageId("w1"));
    // The details list it too, and a click there opens the same page.
    const row = [...document.querySelectorAll<HTMLButtonElement>('[aria-label="Team work"] button')];
    expect(row.map((entry) => entry.textContent)).toEqual(["Rebuild the payment stepPlanning"]);
  });

  it("shows beside the chat what each member is doing, asks or did today", async () => {
    vi.useFakeTimers({ now: new Date(2026, 10, 30, 12, 0), toFake: ["Date"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    const job = (taskId: string, buddyId: string, extra: Partial<TaskProjection>): TaskProjection =>
      ({
        taskId,
        buddyId,
        projectId: "p1",
        goal: taskId,
        kind: "job",
        origin: { kind: "chat", groupId: "g1" },
        status: "working",
        picks: [],
        questions: [],
        revisions: [],
        reviews: [],
        createdAt: at,
        updatedAt: at,
        ...extra,
      }) as unknown as TaskProjection;
    const result = (proof: string, files = 0) =>
      ({
        proof,
        files,
        insertions: 0,
        deletions: 0,
        durationMs: 0,
        overlaps: [],
        screenshots: [],
        summary: "Done",
      }) as unknown as TaskProjection["result"];
    const crew = ["b4", "b5", "b6", "b7"].map((id, order) => buddy(id, `Buddy ${id}`, order + 3));
    const state = projection({
      buddies: [...team, ...crew],
      buddyGroups: [{ ...checkout, buddyIds: ["b2", "b3", "b4", "b5", "b6"] }],
      tasks: [
        job("Fix the cart total", "b2", {
          threadId: "t1",
          startedAt: minutesAgo(4),
          tries: [{}] as unknown as NonNullable<TaskProjection["tries"]>,
        }),
        job("Test the checkout", "b3", { status: "needs_you", needs: { kind: "question", text: "Which browser?" } }),
        job("Compare three payment providers", "b4", { status: "queued" }),
        job("Something private", "b5", { origin: { kind: "chat" }, threadId: "t2", startedAt: minutesAgo(1) }),
        job("Add the contact page", "b2", { status: "closed", endedAt: minutesAgo(30), result: result("checked") }),
        job("Prices from 3 shops", "b4", { status: "closed", endedAt: minutesAgo(20), result: result("shown", 1) }),
        job("Last week's fix", "b2", { status: "closed", endedAt: minutesAgo(7 * 24 * 60), result: result("checked") }),
        job("Done elsewhere", "b2", { origin: { kind: "chat" }, status: "closed", endedAt: minutesAgo(5) }),
      ],
      activities: [
        { activityId: "a1", threadId: "t1", kind: "command", title: "npm test", status: "running" },
        { activityId: "a2", threadId: "t2", kind: "command", title: "secret-step", status: "running" },
      ] as unknown as RuntimeProjection["activities"],
    });
    const { onSelect } = await render(state, groupPageId("g1"));
    const rows = [...document.querySelectorAll<HTMLButtonElement>('[aria-label="What each is doing"] button')];
    const parts = (row: HTMLElement) => [...row.querySelectorAll("[data-part]")].map((part) => part.textContent);
    expect(rows.map(parts)).toEqual([
      ["Builder", "Lead", "4 min", "Fix the cart total", expect.stringMatching(/ · try 2 of 8$/u)],
      ["Tester", "Needs you", "Which browser?"],
      ["Buddy b4", "Next", "Compare three payment providers"],
      ["Buddy b5", "Other work"],
      ["Buddy b6", "Free"],
    ]);
    // A click goes to the job's card here, never off to the buddy's own chat. With no job here there is nothing to open.
    const shown: (string | null)[] = [];
    Element.prototype.scrollIntoView = function (this: Element) {
      shown.push(this.getAttribute("data-task"));
    };
    onTestFinished(() => {
      Reflect.deleteProperty(Element.prototype, "scrollIntoView");
    });
    shown.length = 0;
    for (const row of rows) await act(async () => row.click());
    expect(shown).toEqual(["Fix the cart total", "Test the checkout", "Compare three payment providers"]);
    expect(rows.map((row) => row.disabled)).toEqual([false, false, false, true, true]);
    const done = [...document.querySelectorAll<HTMLButtonElement>('[aria-label="Done today"] button')];
    expect(done.map(parts)).toEqual([
      ["Prices from 3 shops", "Buddy b4 · 1 file"],
      ["Add the contact page", "Builder · checked"],
    ]);
    await act(async () => done[0]?.click());
    expect(shown.at(-1)).toBe("Prices from 3 shops");
    expect(onSelect).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain("secret-step");
    // The chat itself has no row of names over it.
    expect(document.querySelector('[role="log"]')?.textContent).not.toContain("Free");
  });

  it("says when a member's work is ready to look at, or failed, instead of calling it free", async () => {
    const job = (buddyId: string, goal: string, status: string): TaskProjection =>
      ({
        ...{ taskId: goal, buddyId, projectId: "p1", goal, kind: "job", status, createdAt: at, updatedAt: at },
        ...{ origin: { kind: "chat", groupId: "g1" }, picks: [], questions: [], revisions: [], reviews: [] },
      }) as unknown as TaskProjection;
    const tasks = [job("b2", "Add `own.txt`", "ready"), job("b3", "Test the checkout", "failed")];
    await render(projection({ buddyGroups: [checkout], tasks }), groupPageId("g1"));
    const rows = [...document.querySelectorAll<HTMLButtonElement>('[aria-label="What each is doing"] button')];
    expect(rows.map((row) => [...row.querySelectorAll("[data-part]")].map((part) => part.textContent))).toEqual([
      ["Builder", "Lead", "Needs you", "Add own.txt", "Ready to look at"],
      ["Tester", "Failed", "Test the checkout"],
    ]);
    expect(rows.map((row) => row.disabled)).toEqual([false, false]);
  });

  it("edits and deletes a group from its settings, behind the gear", async () => {
    const { commands } = await render(projection({ buddyGroups: [checkout] }), groupPageId("g1"));
    await act(async () => buttonNamed("Group settings").click());
    expect(document.querySelector('[aria-label="What each is doing"]')).toBeNull();
    // One plain list. Stop all work is there only while there is work.
    expect([...document.querySelectorAll(".gset-label")].map((label) => label.textContent)).toEqual([
      "Group",
      "Notes",
      "Reviews",
      "Standup",
      "Weekly budget",
      "Pause",
    ]);
    expect(document.body.textContent).not.toContain("Stop all work");
    await act(async () => document.querySelector<HTMLInputElement>('[role="switch"][aria-label="Pause"]')?.click());
    expect(commands.at(-1)).toMatchObject({ type: "buddies.group.update", changes: { paused: true } });
    await act(async () => buttonNamed("Group, 2 buddies · shop").click());
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Edit group");
    await act(async () => buttonNamed("Cancel").click());
    // A menu opens down, under its row, not up over the window's own buttons.
    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label^="Reviews"]')?.click());
    expect(document.querySelector("[data-side]")?.getAttribute("data-side")).toBe("bottom");
    await act(async () => document.querySelector<HTMLElement>('[role="option"]')?.click());
    await act(async () => buttonNamed("Back").click());
    expect(document.querySelector('[aria-label="What each is doing"]')).not.toBeNull();
    await act(async () => buttonNamed("Group settings").click());
    await act(async () => buttonNamed("Delete group").click());
    await act(async () => buttonNamed("Delete").click());
    expect(commands.at(-1)).toEqual({ type: "buddies.group.remove", groupId: "g1" });
  });

  it("keeps groups off the sidebar: Buddies is one line, lit while a group is open", async () => {
    const onOpen = vi.fn();
    const state = projection({ buddyGroups: [checkout], goals: [work({ status: "needs_you" })] });
    await renderWithRuntime(<SidebarBuddies projection={state} onOpen={onOpen} active={groupPageId("g1")} />, () => ({
      result: {},
    }));
    expect(document.body.textContent).not.toContain("Checkout revamp");
    const line = document.querySelector<HTMLButtonElement>(".sidebar-team");
    expect(line?.getAttribute("aria-current")).toBe("page");
    await act(async () => line?.click());
    expect(onOpen).toHaveBeenLastCalledWith();
  });
});
