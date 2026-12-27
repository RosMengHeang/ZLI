import { ProjectionStore } from "@zli-v2/client-runtime";
import {
  deriveSharedProjectContexts,
  pruneDevServers,
  RuntimeEvent,
  type RuntimeEventEnvelope,
  RuntimeProjection,
} from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";
import type { ZodType } from "zod";

import { createEmptyProjection, projectEvent } from "./projector.js";

const uuid = (kind: number, index: number) =>
  `00000000-0000-4000-8000-${String(kind).padStart(6, "0")}${String(index).padStart(6, "0")}`;
const at = (sequence: number) => new Date(Date.UTC(2026, 8, 21) + sequence * 1_000).toISOString();

const idKinds = new Map<string, number>();

/** Invented values for any schema. Ids come from a few per kind, so events hit records that exist and some that don't. */
class Samples {
  #state: number;

  constructor(
    seed: number,
    /** Fills the top of the projection, so no list is missing. */
    readonly everyList = false,
  ) {
    this.#state = seed;
  }

  int(limit: number): number {
    this.#state = (Math.imul(this.#state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((this.#state / 2 ** 32) * limit);
  }

  pick<T>(values: readonly T[]): T {
    const value = values[this.int(values.length)];
    if (value === undefined) throw new Error("Nothing to pick from");
    return value;
  }

  id(path: readonly string[]): string {
    const name = (path.at(-1) ?? "").replace(/s$/u, "");
    let kind = name === "id" ? `${(path.at(-2) ?? "").replace(/s$/u, "")}Id` : name;
    if (/thread|continues|joins|forkOf/iu.test(kind)) kind = "threadId";
    if (/worktree|snapshotOf/iu.test(kind)) kind = "worktreeId";
    if (!idKinds.has(kind)) idKinds.set(kind, idKinds.size + 1);
    return uuid(idKinds.get(kind) ?? 0, this.int(4));
  }

  /** One value the schema accepts, checks and all. */
  of(schema: ZodType, path: readonly string[] = []): unknown {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const parsed = schema.safeParse(this.#build(schema, path));
      if (parsed.success) return parsed.data;
    }
    throw new Error(`No sample for ${path.join(".") || "schema"}`);
  }

  #build(schema: ZodType, path: readonly string[]): unknown {
    // biome-ignore lint/suspicious/noExplicitAny: zod describes each kind of schema in its own shape.
    const def = (schema as any)._zod.def;
    switch (def.type) {
      case "object":
        return Object.fromEntries(
          Object.entries(def.shape as Record<string, ZodType>).flatMap(([key, field]) => {
            const value = this.#build(field, [...path, key]);
            return value === undefined ? [] : [[key, value]];
          }),
        );
      case "optional":
      case "default":
        return (this.everyList && path.length < 2) || this.int(2) ? this.#build(def.innerType, path) : undefined;
      case "nullable":
        return this.int(4) ? this.#build(def.innerType, path) : null;
      case "array":
        return Array.from({ length: this.everyList && path.length < 2 ? 3 : this.int(4) }, () =>
          this.#build(def.element, path),
        );
      case "record":
        return { key: "value" };
      case "union":
        return this.#build(this.pick(def.options as ZodType[]), path);
      case "lazy":
        return this.#build(def.getter(), path);
      case "pipe":
        return this.#build(def.in, path);
      case "literal":
        return this.pick(def.values);
      case "enum":
        return this.pick(Object.values(def.entries));
      case "boolean":
        return this.int(2) === 1;
      case "unknown":
        return "value";
      case "number":
        return this.pick([0, 1, 2, 3_000, 9_000].filter((value) => schema.safeParse(value).success));
      case "string": {
        const texts = [
          this.id(path),
          `text ${this.int(5)}`,
          `name${this.int(5)}`,
          at(this.int(5)),
          `http://localhost:${3_000 + this.int(3)}/`,
          "0 9 * * 1",
          `${this.int(10)}`.repeat(40),
          `${this.int(10)}`.repeat(16),
          "acp:agent",
          "data:image/png;base64,AAAA",
        ].filter((value) => schema.safeParse(value).success);
        return /ids?$/iu.test(path.at(-1) ?? "") && texts[0] ? texts[0] : this.pick(texts);
      }
      default:
        throw new Error(`No sample for a ${def.type} at ${path.join(".")}`);
    }
  }
}

/** Requests a reactor picks up, and notes for the log. */
const CHANGES_NOTHING = new Set<string>([
  "runtime.ready",
  "runtime.reactor.failed",
  "runtime.event.unknown",
  "project.archive.requested",
  "worktree.remove.requested",
  "worktree.archive.requested",
  "worktree.setup.retry.requested",
  "terminal.write.requested",
  "terminal.resize.requested",
  "terminal.stop.requested",
  "thread.respond.requested",
  "thread.user-input.requested",
  "review.refresh.requested",
  "review.diff.requested",
  "review.commit.requested",
  "review.merge.requested",
  "review.abortMerge.requested",
  "diagnostics.bundle.requested",
]);

const schemas = new Map(RuntimeEvent.options.map((option) => [[...option.shape.type.values][0] as string, option]));
const samples = new Samples(7);
const event = (type: string) => samples.of(schemas.get(type) as ZodType, [type]) as RuntimeEvent;
const envelope = (sequence: number, value: RuntimeEvent): RuntimeEventEnvelope => ({
  protocolVersion: 1,
  sequence,
  eventId: uuid(0, sequence) as RuntimeEventEnvelope["eventId"],
  occurredAt: at(sequence),
  event: value,
});

const empty = createEmptyProjection({
  environmentId: uuid(0, 1),
  label: "Local",
  protocolVersion: 1,
  capabilities: {},
} as RuntimeProjection["environment"]);

/** Every list filled, no record twice, as the runtime would keep it. */
function filled(seed: number): RuntimeProjection {
  const projection = new Samples(seed, true).of(RuntimeProjection) as RuntimeProjection;
  const unique = Object.fromEntries(
    Object.entries(projection).map(([key, value]) => {
      if (!Array.isArray(value)) return [key, value];
      const seen = new Set<unknown>();
      return [key, value.filter((item) => !seen.has(Object.values(item)[0]) && seen.add(Object.values(item)[0]))];
    }),
  ) as RuntimeProjection;
  const base = { ...unique, lastSequence: 0 };
  return { ...base, projectContexts: deriveSharedProjectContexts(base), devServers: pruneDevServers(base) };
}

const plain = (projection: RuntimeProjection | undefined) => JSON.parse(JSON.stringify(projection));

/** Folds the event in the runtime and in a client, and expects the same projection from both. */
function foldInBoth(store: ProjectionStore, before: RuntimeProjection, value: RuntimeEvent): RuntimeProjection {
  const next = envelope(before.lastSequence + 1, value);
  const after = projectEvent(before, next);
  expect(store.applyValidated(next), value.type).toBe("applied");
  expect(plain(store.current()), JSON.stringify(value)).toEqual(plain(after));
  return after;
}

function clientAt(projection: RuntimeProjection): ProjectionStore {
  const store = new ProjectionStore();
  store.replaceValidated(projection);
  return store;
}

/** The runtime refuses an id that is taken, so its projector does not look for one. */
function refused(projection: RuntimeProjection, value: RuntimeEvent): boolean {
  switch (value.type) {
    case "project.registered":
      return projection.projects.some((project) => project.projectId === value.project.projectId);
    case "worktree.create.requested":
    case "worktree.imported":
      return projection.worktrees.some((worktree) => worktree.worktreeId === value.worktree.worktreeId);
    case "terminal.create.requested":
      return projection.terminals.some((terminal) => terminal.terminalId === value.terminal.terminalId);
    case "thread.start.requested":
      return projection.threads.some((thread) => thread.threadId === value.thread.threadId);
    default:
      return false;
  }
}

describe("client projection", () => {
  const bases = [empty, ...Array.from({ length: 6 }, (_, index) => filled(index + 1))];

  it.each([...schemas.keys()])("folds %s as the runtime does", (type) => {
    let changed = false;
    for (let round = 0; round < 4 || (!changed && !CHANGES_NOTHING.has(type) && round < 60); round += 1) {
      for (const base of bases) {
        const value = event(type);
        if (refused(base, value)) continue;
        const after = foldInBoth(clientAt(base), base, value);
        const { lastSequence: _, ...rest } = after;
        const { lastSequence: __, ...was } = base;
        changed ||= JSON.stringify(rest) !== JSON.stringify(was);
      }
    }
    // An event only the samples failed to reach would pass by doing nothing.
    expect(changed).toBe(!CHANGES_NOTHING.has(type));
  });

  it.each([1, 2, 3])("stays the same over a long run of mixed events (%i)", (seed) => {
    let runtime = filled(seed);
    const store = clientAt(runtime);
    const types = [...schemas.keys()];
    for (let step = 0; step < 1_000; step += 1) {
      const value = event(samples.pick(types));
      if (!refused(runtime, value)) runtime = foldInBoth(store, runtime, value);
    }
    expect(runtime.lastSequence).toBeGreaterThan(900);
  });

  it("follows worktree setups through their order, an unknown worktree, and a removed one", () => {
    const setup = (worktree: number, status: string) =>
      RuntimeEvent.parse({
        type: "worktree.setup.changed",
        setup: {
          worktreeId: uuid(90, worktree),
          projectId: uuid(91, 1),
          status,
          commands: ["pnpm install"],
          commandsHash: "hash",
          copied: [],
          skipped: [],
          copyDone: true,
        },
      });
    const responded = (worktree: number, decision: string) =>
      RuntimeEvent.parse({
        type: "worktree.setup.responded",
        worktreeId: uuid(90, worktree),
        commandsHash: "hash",
        decision,
      });
    const removed = (type: string, worktree: number) => RuntimeEvent.parse({ type, worktreeId: uuid(90, worktree) });
    let runtime = empty;
    const store = clientAt(runtime);
    const fold = (value: RuntimeEvent) => {
      runtime = foldInBoth(store, runtime, value);
      return store.current()?.worktreeSetups?.map((item) => `${Number(item.worktreeId.slice(-2))} ${item.status}`);
    };

    // None of these worktrees is registered: a setup is kept by its own id.
    fold(setup(1, "waiting"));
    fold(setup(2, "waiting"));
    fold(setup(3, "copying"));
    expect(fold(setup(1, "waiting"))).toEqual(["2 waiting", "3 copying", "1 waiting"]);
    expect(fold(responded(9, "always"))).toEqual(["2 waiting", "3 copying", "1 waiting"]);
    expect(fold(responded(3, "always"))).toEqual(["2 waiting", "3 copying", "1 waiting"]);
    expect(fold(responded(2, "skip"))).toEqual(["2 skipped", "3 copying", "1 waiting"]);
    expect(fold(responded(1, "run-once"))).toEqual(["2 skipped", "3 copying", "1 running"]);
    expect(fold(removed("worktree.removed", 3))).toEqual(["2 skipped", "1 running"]);
    expect(fold(removed("worktree.archived", 2))).toEqual(["1 running"]);
    // A last report can arrive after its worktree is gone.
    expect(fold(setup(3, "failed"))).toEqual(["1 running", "3 failed"]);
  });

  it("keeps the same messages and steps once a chat reaches its limit", () => {
    let runtime = filled(1);
    const threadId = runtime.threads[0]?.threadId;
    const many = (count: number, make: (index: number) => object) => Array.from({ length: count }, (_, i) => make(i));
    runtime = RuntimeProjection.parse({
      ...runtime,
      messages: many(1_000, (i) => ({ messageId: `m${i}`, threadId, role: "user", text: "hi" })),
      activities: many(2_000, (i) => ({
        activityId: `a${i}`,
        threadId,
        kind: "command",
        title: "x",
        status: "running",
      })),
    });
    const store = clientAt(runtime);
    for (let i = 0; i < 3; i += 1) {
      const message = { messageId: `new${i}`, threadId, role: "assistant", text: "hello" };
      const activity = { activityId: `new${i}`, threadId, kind: "command", title: "y", status: "running" };
      runtime = foldInBoth(store, runtime, RuntimeEvent.parse({ type: "thread.message.appended", message }));
      runtime = foldInBoth(store, runtime, RuntimeEvent.parse({ type: "thread.activity.updated", activity }));
    }
    runtime = foldInBoth(
      store,
      runtime,
      RuntimeEvent.parse({ type: "thread.status.changed", threadId, status: "idle" }),
    );
    expect(runtime.messages).toHaveLength(1_000);
    expect(runtime.activities).toHaveLength(2_000);
  });

  it("still asks for a fresh copy when an event was missed", () => {
    for (const type of schemas.keys()) {
      const store = clientAt(empty);
      expect(store.applyValidated(envelope(2, event(type))), type).toBe("gap");
      expect(store.current()?.lastSequence).toBe(0);
    }
  });
});
