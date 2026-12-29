import { readFileSync } from "node:fs";
import { RuntimeEvent, RuntimeEventEnvelope, type RuntimeProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";
import * as z from "zod";

import { REPLAYED_BY_EARLIER_VERSIONS, SKIPPED_BY_EARLIER_VERSIONS } from "./earlierVersions.js";
import { createEmptyProjection, projectEvent } from "./projector.js";

type Schema = { [key: string]: unknown };
/**
 * Frozen output of version 0.1.24: the event types it knows, its schemas for the ones on the list, and the projection
 * it made of `events`, a run with every listed type and the fields added since. Never regenerate it from newer code.
 */
const earlier = JSON.parse(readFileSync(new URL("./earlierVersions.fixture.json", import.meta.url), "utf8")) as {
  knownTypes: string[];
  schemas: Record<string, Schema>;
  events: unknown[];
  projection: RuntimeProjection;
};

/** Rare, or not safe to leave: 0.1.24 may refuse the event, skip a chat it brings, or was not checked with it. */
const WRITE_FULL_SNAPSHOT: readonly string[] = [
  "runtime.ready",
  "project.archive.requested",
  "project.archived",
  "project.agents.changed",
  "project.notes.changed",
  "runtime.reactor.failed",
  "terminal.create.requested",
  "terminal.write.requested",
  "terminal.resize.requested",
  "terminal.stop.requested",
  "terminal.renamed",
  "thread.move.changed",
  "thread.imported",
  "thread.limit.resume.changed",
  "thread.user-input.requested",
  "browser.updated",
  "browser.closed",
  "review.diff.requested",
  "review.commit.requested",
  "review.merge.requested",
  "review.abortMerge.requested",
  "review.archived",
  "diagnostics.bundle.requested",
  "diagnostics.bundle.created",
  "diagnostics.bundle.failed",
  "legacy.scan.requested",
  "legacy.scan.completed",
  "legacy.import.requested",
  "legacy.import.completed",
  "legacy.rollback.requested",
  "legacy.rollback.completed",
  "legacy.operation.failed",
  "worktree.setup.changed",
  "worktree.setup.responded",
  "worktree.setup.retry.requested",
  "project.setup.trusted",
  "huddle.created",
  "huddle.renamed",
  "huddle.archived",
  "huddle.member.joined",
  "huddle.member.left",
  "huddle.posted",
  "huddle.decision.changed",
  "huddle.resumed",
  "huddle.lead.changed",
  "huddle.member.read",
  "huddle.delivery.changed",
  "huddle.release.requested",
  "buddy.created",
  "buddy.updated",
  "buddy.archived",
  "buddy.primary.changed",
  "buddy.reordered",
  "buddy.handoff.set",
  "buddy.handoff.removed",
  "buddy.memory.proposed",
  "buddy.memory.accepted",
  "buddy.memory.added",
  "buddy.memory.removed",
  "buddy.playbook.saved",
  "buddy.playbook.removed",
  "buddy.chat.sent",
  "buddy.chat.replied",
  "buddy.chat.thread.set",
  "buddies.paused",
  "buddies.resumed",
  "buddies.quality.changed",
  "buddies.jobs.changed",
  "buddies.about.added",
  "buddies.about.removed",
  "task.assigned",
  "task.preparing",
  "task.started",
  "task.status.changed",
  "task.question.asked",
  "task.question.answered",
  "task.finished",
  "task.result.recorded",
  "task.review.attached",
  "task.revised",
  "task.continued",
  "task.waiting",
  "task.shipped",
  "task.cancelled",
  "task.closed",
  "task.retried",
  "task.engine.changed",
  "routine.created",
  "routine.updated",
  "routine.removed",
  "routine.paused.changed",
  "routine.fired",
  "task.takeover.started",
  "task.takeover.ended",
  "buddy.home.set",
  "goal.created",
  "goal.round.started",
  "goal.finished",
  "goal.stopped",
  "goal.resumed",
  "goal.needed",
  "goal.plan.submitted",
  "goal.plan.approved",
  "goal.task.added",
  "goal.task.accepted",
  "goal.task.dropped",
  "goal.task.budget.set",
  "goal.combining",
  "goal.merged",
  "goal.conflicted",
  "goal.combined",
  "goal.pr.set",
  "buddies.team.changed",
  "buddies.group.created",
  "buddies.group.updated",
  "buddies.group.removed",
  "buddies.watch.changed",
  "buddies.watch.offer.made",
  "buddies.watch.muted",
  "buddies.follow.added",
  "buddies.follow.removed",
  "buddies.manage.added",
  "buddies.manage.removed",
  "buddies.manage.stepped",
  "buddy.report.posted",
  "buddy.report.settled",
  "runtime.event.unknown",
];

const isObject = (value: unknown): value is Schema =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Where `now` allows something `then` refuses, or changed in a way that cannot be told. Added fields are dropped. */
function refusals(then: unknown, now: unknown, at: string): string[] {
  if (JSON.stringify(then) === JSON.stringify(now)) return [];
  if (!isObject(then) || !isObject(now)) return [at];
  return [...new Set([...Object.keys(then), ...Object.keys(now)])].flatMap((key) => {
    const [before, after] = [then[key], now[key]];
    if (key === "properties" && isObject(before) && isObject(after)) {
      const added = Object.keys(after).filter((name) => !(name in before));
      return [
        ...(then.additionalProperties === false ? added.map((name) => `${at}.${name}`) : []),
        ...Object.keys(before).flatMap((name) =>
          name in after ? refusals(before[name], after[name], `${at}.${name}`) : [],
        ),
      ];
    }
    if (key === "required" && Array.isArray(before))
      return before.filter((name) => !(after as unknown[] | undefined)?.includes(name)).map((name) => `${at}.${name}`);
    if (key === "required") return [];
    if (key === "enum" && Array.isArray(before) && Array.isArray(after))
      return after.filter((value) => !before.includes(value)).map((value) => `${at}: ${value}`);
    if ((key === "anyOf" || key === "oneOf") && Array.isArray(before) && Array.isArray(after))
      return before.length === after.length
        ? before.flatMap((option, index) => refusals(option, after[index], `${at}[${index}]`))
        : [`${at}.${key}`];
    return refusals(before, after, `${at}.${key}`);
  });
}

function schemaOf(type: string): Schema {
  const option = RuntimeEvent.options.find((candidate) => candidate.shape.type.value === type);
  if (!option) throw new Error(`No event ${type}.`);
  const { $schema: _, ...schema } = z.toJSONSchema(option, { io: "input", unrepresentable: "any" });
  return JSON.parse(JSON.stringify(schema)) as Schema;
}

/** The first place `then` holds a value `now` does not. */
function difference(then: unknown, now: unknown, at = ""): string | undefined {
  if (typeof then !== "object" || then === null || typeof now !== "object" || now === null)
    return JSON.stringify(then) === JSON.stringify(now) ? undefined : `${at}: ${JSON.stringify(then)}`;
  if (Array.isArray(then) && then.length !== (now as unknown[]).length) return `${at}.length`;
  for (const [key, value] of Object.entries(then)) {
    const found = difference(value, (now as Schema)[key], `${at}.${key}`);
    if (found) return found;
  }
  return undefined;
}

describe("events left for version 0.1.24 to replay", () => {
  // If this fails, take the type off REPLAYED_BY_EARLIER_VERSIONS: 0.1.24 would refuse to open the database.
  it.each(REPLAYED_BY_EARLIER_VERSIONS)("%s holds no value it refuses", (type) => {
    expect(refusals(earlier.schemas[type], schemaOf(type), type)).toEqual([]);
  });

  it("finds a value added to a schema", () => {
    const setup = (statuses: string[], extra: Schema = {}) => ({
      properties: { status: { enum: statuses }, title: { type: "string", maxLength: 80 }, ...extra },
      required: ["status"],
    });
    expect(refusals(setup(["a"]), setup(["a"], { added: {} }), "x")).toEqual([]);
    expect(refusals(setup(["a"]), setup(["a", "b"]), "x")).toEqual(["x.status: b"]);
    expect(refusals(setup(["a"]), setup(["a"], { title: { type: "string", maxLength: 90 } }), "x")).toEqual([
      "x.title.maxLength",
    ]);
    expect(refusals(setup(["a"]), { ...setup(["a"]), required: [] }, "x")).toEqual(["x.status"]);
  });

  // A new event type fails here until it is on one of the three lists.
  it("is decided for every event type", () => {
    const decided = [...REPLAYED_BY_EARLIER_VERSIONS, ...SKIPPED_BY_EARLIER_VERSIONS, ...WRITE_FULL_SNAPSHOT];
    const types = RuntimeEvent.options.map((option) => option.shape.type.value);
    expect([...decided].sort()).toEqual([...types].sort());
  });

  it("skips only types it does not know", () => {
    expect(SKIPPED_BY_EARLIER_VERSIONS.filter((type) => earlier.knownTypes.includes(type))).toEqual([]);
  });

  it("makes the same chats of them as this version", () => {
    let projection = createEmptyProjection(earlier.projection.environment);
    const seen = new Set<string>();
    for (const stored of earlier.events) {
      const envelope = RuntimeEventEnvelope.parse(stored);
      seen.add(envelope.event.type);
      projection = projectEvent(projection, envelope);
    }
    expect(REPLAYED_BY_EARLIER_VERSIONS.filter((type) => !seen.has(type))).toEqual([]);
    expect(difference(earlier.projection, JSON.parse(JSON.stringify(projection)))).toBeUndefined();
  });
});
