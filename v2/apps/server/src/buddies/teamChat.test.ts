import {
  applyBuddyEvent,
  type BuddyEvent,
  type BuddyMessage,
  EnvironmentId,
  isGroupSumUp,
  type RuntimeCommand,
  type RuntimeProjection,
  teamTargets,
} from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { decide } from "../orchestration/decider.js";
import { teamOf } from "./BuddyChatReactor.js";

const PRIMARY = "00000000-0000-4000-8000-000000000501";
const BOB = "00000000-0000-4000-8000-000000000502";
const BOBBY = "00000000-0000-4000-8000-000000000503";
const TEAM_MESSAGE = "00000000-0000-4000-8000-000000000599";

function empty(): RuntimeProjection {
  return {
    environment: {
      environmentId: EnvironmentId.parse("00000000-0000-4000-8000-000000000401"),
      label: "team",
      protocolVersion: 1,
      capabilities: {},
    },
    projects: [],
    worktrees: [],
    threads: [],
    terminals: [],
    browserTabs: [],
    attention: [],
    lastSequence: 0,
  };
}

function run(commands: RuntimeCommand[], start = empty()): RuntimeProjection {
  let state = start;
  for (const command of commands)
    for (const event of decide(state, command))
      state = { ...state, ...applyBuddyEvent(state, event as BuddyEvent, "2026-11-20T09:00:00.000Z") };
  return state;
}

const create = (buddyId: string, name: string): RuntimeCommand => ({
  type: "buddy.create",
  buddy: {
    buddyId,
    name,
    color: "jade",
    role: "buddy",
    engine: { mode: "auto" },
    permissionMode: "full-access",
    maxActiveJobs: 2,
    handoffs: [],
  },
});

const team = () => run([create(PRIMARY, "Pip"), create(BOB, "Bob"), create(BOBBY, "Bobby")]);
const send = (text: string): RuntimeCommand => ({ type: "buddies.team.send", messageId: TEAM_MESSAGE, text });
const names = (state: RuntimeProjection, text: string) => teamTargets(state, text).map((buddy) => buddy.name);

describe("teamTargets", () => {
  it("reaches each buddy named whole, in any case", () => {
    expect(names(team(), "@bob and @BOBBY, look at this")).toEqual(["Bob", "Bobby"]);
    expect(names(team(), "@Bobby only")).toEqual(["Bobby"]);
    expect(names(team(), "ask @Bob.")).toEqual(["Bob"]);
  });

  it("does not match a name inside a longer word or an address", () => {
    expect(names(team(), "@Bo can you check?")).toEqual(["Pip"]);
    expect(names(team(), "mail bob@bobs.dev")).toEqual(["Pip"]);
  });

  it("goes to the Primary when nobody is named", () => {
    expect(names(team(), "what is everyone doing?")).toEqual(["Pip"]);
  });
});

describe("buddies.team.send", () => {
  it("lands one copy per mentioned buddy, each tagged with the team message", () => {
    const state = run([send("@Bob @Bobby run the tests")], team());
    const copies = state.buddyMessages ?? [];
    expect(copies.map((message) => message.buddyId)).toEqual([BOB, BOBBY]);
    expect(copies.every((message) => message.team === TEAM_MESSAGE && message.role === "you")).toBe(true);
  });

  it("lands once however often it is sent", () => {
    const state = run([send("@Bob hi"), send("@Bob hi")], team());
    expect(state.buddyMessages).toHaveLength(1);
  });

  it("skips a removed buddy and falls back to the Primary", () => {
    const state = run([{ type: "buddy.archive", buddyId: BOB }, send("@Bob hi")], team());
    expect((state.buddyMessages ?? []).map((message) => message.buddyId)).toEqual([PRIMARY]);
  });
});

describe("teamOf", () => {
  const message = (extra: Partial<BuddyMessage>): BuddyMessage => ({
    messageId: "m",
    buddyId: BOB,
    role: "you",
    text: "hi",
    at: "2026-11-20T09:00:00.000Z",
    ...extra,
  });

  it("tags a reply with the team message it answers", () => {
    expect(teamOf([message({ team: TEAM_MESSAGE })])).toEqual({ team: TEAM_MESSAGE });
  });

  it("leaves a 1:1 reply untagged", () => {
    expect(teamOf([message({})])).toEqual({});
  });
});

describe("groups", () => {
  const GROUP = "00000000-0000-4000-8000-000000000601";
  const makeGroup = (
    extra: Partial<{ buddyIds: string[]; leadId: string; projectId: string }> = {},
  ): RuntimeCommand => ({
    type: "buddies.group.create",
    group: { groupId: GROUP, name: "Checkout revamp", buddyIds: [BOB, BOBBY], leadId: BOB, ...extra },
  });
  const say = (text: string): RuntimeCommand => ({
    type: "buddies.team.send",
    messageId: TEAM_MESSAGE,
    text,
    groupId: GROUP,
  });
  const reached = (state: RuntimeProjection) => (state.buddyMessages ?? []).map((message) => message.buddyId);

  it("sends a message that names nobody to the group's lead, tagged with the group", () => {
    const state = run([makeGroup(), say("plan the payment step")], team());
    expect(reached(state)).toEqual([BOB]);
    expect(state.buddyMessages?.[0]).toMatchObject({ team: TEAM_MESSAGE, group: GROUP });
  });

  it("reaches the members it names, and never someone outside the group", () => {
    expect(reached(run([makeGroup(), say("@Bobby check the coupon field")], team()))).toEqual([BOBBY]);
    expect(reached(run([makeGroup(), say("@Pip what do you think?")], team()))).toEqual([BOB]);
  });

  it("hands the lead to the next member when the lead leaves or is removed", () => {
    const edited = run(
      [makeGroup(), { type: "buddies.group.update", groupId: GROUP, changes: { buddyIds: [BOBBY, PRIMARY] } }],
      team(),
    );
    expect(edited.buddyGroups?.[0]).toMatchObject({ buddyIds: [BOBBY, PRIMARY], leadId: BOBBY });
    const archived = run([makeGroup(), { type: "buddy.archive", buddyId: BOB }], team());
    expect(archived.buddyGroups?.[0]).toMatchObject({ buddyIds: [BOBBY], leadId: BOBBY });
  });

  it("refuses a lead outside the group, a project ZLI does not have, and work for a deleted group", () => {
    expect(() => run([makeGroup({ leadId: PRIMARY })], team())).toThrow("The lead has to be in the group.");
    expect(() => run([makeGroup({ projectId: "nowhere" })], team())).toThrow("That project is not in ZLI.");
    const gone = run([makeGroup(), { type: "buddies.group.remove", groupId: GROUP }], team());
    expect(gone.buddyGroups).toEqual([]);
    expect(() => run([say("hello")], gone)).toThrow("That group was deleted.");
  });

  it("takes the project off a group when changed to null", () => {
    const start = { ...team(), projects: [{ projectId: "p1", path: "/work/shop", name: "shop" }] } as RuntimeProjection;
    const state = run(
      [makeGroup({ projectId: "p1" }), { type: "buddies.group.update", groupId: GROUP, changes: { projectId: null } }],
      start,
    );
    expect(state.buddyGroups?.[0]?.projectId).toBeUndefined();
  });
});

describe("group features", () => {
  it("tells the lead's sum-up request apart from the person's messages", () => {
    expect(isGroupSumUp({ role: "you", team: "t1" })).toBe(true);
    expect(isGroupSumUp({ role: "you", team: "t1", group: "g1" })).toBe(false);
    expect(isGroupSumUp({ role: "you", team: "t1", from: "b1" })).toBe(false);
    expect(isGroupSumUp({ role: "you" })).toBe(false);
    expect(isGroupSumUp({ role: "buddy", team: "t1" })).toBe(false);
  });

  const GROUP = "00000000-0000-4000-8000-000000000611";
  const makeGroup: RuntimeCommand = {
    type: "buddies.group.create",
    group: { groupId: GROUP, name: "Checkout revamp", buddyIds: [BOB, BOBBY], leadId: BOB },
  };
  const say = (text: string): RuntimeCommand => ({
    type: "buddies.team.send",
    messageId: TEAM_MESSAGE,
    text,
    groupId: GROUP,
  });
  const reached = (state: RuntimeProjection) => (state.buddyMessages ?? []).map((message) => message.buddyId);

  it("reaches every member with @all or @everyone, but not with an email address", () => {
    expect(reached(run([makeGroup, say("@all how should we split this?")], team()))).toEqual([BOB, BOBBY]);
    expect(reached(run([makeGroup, say("Thoughts, @Everyone?")], team()))).toEqual([BOB, BOBBY]);
    expect(reached(run([makeGroup, say("mail me at me@all.example")], team()))).toEqual([BOB]);
  });

  it("refuses a message while the group is paused", () => {
    const paused = run(
      [makeGroup, { type: "buddies.group.update", groupId: GROUP, changes: { paused: true } }],
      team(),
    );
    expect(() => decide(paused, say("anyone there?"))).toThrow(/paused/u);
  });

  it("keeps the group's notes, reviews, standup and budget", () => {
    const state = run(
      [
        makeGroup,
        {
          type: "buddies.group.update",
          groupId: GROUP,
          changes: {
            notes: "Use pnpm.",
            reviewRounds: 2,
            budgetUsd: 25,
            standup: { cron: "0 9 * * 1-5", on: true, since: "2026-11-20T08:00:00.000Z" },
          },
        },
      ],
      team(),
    );
    expect(state.buddyGroups?.[0]).toMatchObject({
      notes: "Use pnpm.",
      reviewRounds: 2,
      budgetUsd: 25,
      standup: { cron: "0 9 * * 1-5", on: true },
    });
  });
});
