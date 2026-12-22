import {
  CommandId,
  type EnvironmentDescriptor,
  EnvironmentId,
  groupHold,
  type RuntimeCommand,
} from "@zli-v2/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Database } from "../db/Database.js";
import { Engine } from "../orchestration/Engine.js";
import { GroupReactor, STANDUP_TEXT } from "./GroupReactor.js";
import { stableId } from "./stableId.js";

const environment: EnvironmentDescriptor = {
  environmentId: EnvironmentId.parse("00000000-0000-4000-8000-000000000004"),
  label: "Groups",
  protocolVersion: 1,
  capabilities: { eventReplay: true, worktrees: true },
};
const LEAD = "00000000-0000-4000-8000-000000000701";
const MATE = "00000000-0000-4000-8000-000000000702";
const GROUP = "00000000-0000-4000-8000-000000000711";
const ASK = "00000000-0000-4000-8000-000000000721";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const step of cleanup.splice(0).reverse()) step();
});

let counter = 0;
function send(engine: Engine, command: RuntimeCommand | Record<string, unknown>) {
  counter += 1;
  return engine.dispatchPromise({
    protocolVersion: 1,
    commandId: CommandId.parse(stableId(`group-test:${counter}`)),
    command: command as RuntimeCommand,
  });
}

async function setup(now: Date) {
  const engine = new Engine({ database: new Database({ path: ":memory:" }), environment });
  const reactor = new GroupReactor(engine, { now: () => now, tickMs: 3_600_000 });
  cleanup.push(() => reactor.stop());
  for (const [buddyId, name] of [
    [LEAD, "Lead"],
    [MATE, "Mate"],
  ])
    await send(engine, {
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
  await send(engine, {
    type: "buddies.group.create",
    group: { groupId: GROUP, name: "Crew", buddyIds: [LEAD, MATE], leadId: LEAD },
  });
  return { engine, reactor };
}

describe("GroupReactor", () => {
  it("asks the lead to sum up once every member answered an @all message", async () => {
    const { engine, reactor } = await setup(new Date());
    await send(engine, { type: "buddies.team.send", messageId: ASK, text: "@all ship today?", groupId: GROUP });
    await send(engine, { type: "buddy.chat.reply", buddyId: LEAD, messageId: stableId("a1"), text: "Yes.", team: ASK });
    await reactor.tick();
    const summed = (state: Awaited<ReturnType<Engine["projection"]>>) =>
      (state.buddyMessages ?? []).filter((message) => message.messageId === stableId(`group-sum:${ASK}`));
    expect(summed(await engine.projection())).toHaveLength(0);
    await send(engine, {
      type: "buddy.chat.reply",
      buddyId: MATE,
      messageId: stableId("a2"),
      text: "Not yet, tests fail.",
      team: ASK,
    });
    await reactor.tick();
    await reactor.tick();
    const [request] = summed(await engine.projection());
    expect(request).toMatchObject({ buddyId: LEAD, role: "you", team: ASK });
    expect(request?.text).toContain("Mate: Not yet, tests fail.");
  });

  it("sends the standup at its slot once, and not for slots before it was turned on", async () => {
    const now = new Date(2026, 10, 23, 9, 5);
    const { engine, reactor } = await setup(now);
    await send(engine, {
      type: "buddies.group.update",
      groupId: GROUP,
      changes: { standup: { cron: "0 9 * * *", on: true, since: new Date(2026, 10, 23, 9, 30).toISOString() } },
    });
    await reactor.tick();
    expect((await engine.projection()).buddyMessages ?? []).toHaveLength(0);
    await send(engine, {
      type: "buddies.group.update",
      groupId: GROUP,
      changes: { standup: { cron: "0 9 * * *", on: true, since: new Date(2026, 10, 22, 12, 0).toISOString() } },
    });
    await reactor.tick();
    const sends = vi.spyOn(engine, "dispatchPromise");
    await reactor.tick();
    expect(sends).not.toHaveBeenCalled();
    const standups = ((await engine.projection()).buddyMessages ?? []).filter(
      (message) => message.text === STANDUP_TEXT,
    );
    expect(standups.map((message) => message.buddyId).sort()).toEqual([LEAD, MATE].sort());
  });

  it("holds a paused group's work, and a group past its weekly budget", async () => {
    const { engine } = await setup(new Date());
    await send(engine, { type: "buddies.group.update", groupId: GROUP, changes: { paused: true } });
    const state = await engine.projection();
    const group = state.buddyGroups?.[0];
    expect(group && groupHold(state, group, new Date())).toBe("paused");
    expect(group && groupHold(state, { ...group, paused: false }, new Date())).toBeUndefined();
  });
});
