import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type MachineId,
  MOVE_CHUNK_BYTES,
  type MoveCommand,
  type MoveProgress,
  type MoveStart,
  moveEnded,
  type RpcResponse,
  type RuntimeCommand,
  type RuntimeProjection,
  ThreadId,
} from "@zli-v2/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MoveCoordinator, type MoveMachine, moveProblems } from "./MoveCoordinator.js";
import { MoveJournal } from "./MoveJournal.js";

const CHAT = ThreadId.parse("00000000-0000-4000-8000-0000000000a1");
const NEXT = ThreadId.parse("00000000-0000-4000-8000-0000000000a2");
const COMMIT = "a".repeat(40);
const HERE = "local" as MachineId;
const THERE = "ssh:there" as MachineId;
const PACKAGE = { bytes: MOVE_CHUNK_BYTES * 2 + 10, sha256: "b".repeat(64) };

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "zli-coordinator-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

class Refusal extends Error {}
type Fault = { at: number; when: "before" | "after" };

/** Two runtimes that keep only what a move changes, and a link that can break at any numbered request. */
function world() {
  const source = { state: "here" as "here" | "waiting" | "locked" | "departed", status: "idle" };
  const target = { stage: "none" as "none" | "receiving" | "prepared" | "live", received: 0, written: 0 };
  const state = {
    source,
    target,
    fault: undefined as Fault | undefined,
    requests: 0,
    log: [] as string[],
    online: true,
    refuse: undefined as { type: string; message: string } | undefined,
    freeBytes: 1e12,
    maxLive: 0,
  };
  const live = () => (source.state !== "departed" ? 1 : 0) + (target.stage === "live" ? 1 : 0);

  const onSource = (command: MoveCommand) => {
    switch (command.type) {
      case "machine.move.describe":
        return {
          project: { name: "app", rootCommit: COMMIT },
          platform: "linux",
          branch: "main",
          agent: input.agent,
          changedFiles: 1,
          messages: 2,
          attachments: 0,
          queued: 0,
          memory: true,
          ignored: [],
          leftOut: [],
          commits: [COMMIT],
          windowsUnsafe: [],
          caseClashes: [],
          blockers: [],
        };
      case "machine.move.lock":
        if (source.state === "here" || source.state === "waiting")
          source.state = source.status === "working" ? "waiting" : "locked";
        break;
      case "machine.move.pack":
        if (source.state !== "locked") throw new Refusal("This move was cancelled.");
        return PACKAGE;
      case "machine.move.read":
        if (source.state !== "locked") throw new Refusal("This move was cancelled.");
        return { data: String(Math.min(MOVE_CHUNK_BYTES, PACKAGE.bytes - command.offset)) };
      case "machine.move.depart":
        if (source.state === "here") throw new Refusal("This move was cancelled.");
        source.state = "departed";
        break;
      case "machine.move.undo":
        if (source.state === "departed" && !command.destinationDropped) throw new Refusal("This chat is on There now.");
        source.state = "here";
        return { stage: "none" };
      default:
        break;
    }
    return { stage: source.state === "here" ? "none" : source.state };
  };
  const onTarget = (command: RuntimeCommand) => {
    switch (command.type) {
      case "providers.discover":
        return { providers: [] };
      case "machine.move.probe":
        return { platform: "linux", projects: [], have: { p1: [COMMIT] }, freeBytes: state.freeBytes };
      case "machine.move.write":
        if (target.stage === "none") target.stage = "receiving";
        if (target.stage === "receiving" && command.offset === target.received) {
          target.received += Number(command.data);
          target.written += 1;
        }
        break;
      case "machine.move.prepare":
        if (target.stage === "receiving") {
          if (target.received !== PACKAGE.bytes) throw new Refusal("The package was damaged on the way.");
          target.stage = "prepared";
        }
        break;
      case "machine.move.activate":
        if (target.stage !== "live" && target.stage !== "prepared") throw new Refusal("The chat has not arrived yet.");
        target.stage = "live";
        break;
      case "machine.move.undo":
        if (target.stage === "live") throw new Refusal("The chat is already running here.");
        target.stage = "none";
        target.received = 0;
        break;
      default:
        break;
    }
    return {
      stage: target.stage,
      ...(target.stage === "receiving" ? { received: target.received } : {}),
      ...(target.stage === "live" ? { threadId: NEXT } : {}),
    };
  };
  const machine = (label: string, run: (command: never) => unknown, projection: () => unknown): MoveMachine => ({
    label,
    ...(label === "There" ? { owner: { title: "Send to There?", message: "Someone runs it." } } : {}),
    projection: projection as () => RuntimeProjection,
    command: async (request): Promise<RpcResponse> => {
      const number = ++state.requests;
      const { fault } = state;
      state.log.push(request.command.type);
      if (!state.online || (fault?.at === number && fault.when === "before")) throw new Error("link lost");
      try {
        if (state.refuse?.type === request.command.type) throw new Refusal(state.refuse.message);
        const result = run(request.command as never);
        state.maxLive = Math.max(state.maxLive, live());
        if (fault?.at === number) throw new Error("link lost");
        return { commandId: request.commandId, accepted: true, result };
      } catch (error) {
        if (!(error instanceof Refusal)) throw error;
        return {
          commandId: request.commandId,
          accepted: false,
          error: { code: "invalid_request", message: error.message, retryable: false },
        };
      }
    },
  });
  const machines: Record<string, MoveMachine> = {
    [HERE]: machine("Here", onSource, () => ({ threads: [{ threadId: CHAT, status: source.status }] })),
    [THERE]: machine("There", onTarget, () => ({ threads: [{ threadId: NEXT, status: "idle" }] })),
  };
  return { ...state, state, live, machines };
}
type World = ReturnType<typeof world>;

function coordinator(on: World, options: { retries?: number; confirm?: boolean } = {}) {
  const asked: string[] = [];
  const steps: string[] = [];
  let latest: MoveProgress[] = [];
  const made = new MoveCoordinator({
    journal: new MoveJournal(join(dir, "moves.json")),
    machine: (id) => {
      const found = on.machines[id];
      if (!found) throw new Error("That machine is not added.");
      return found;
    },
    connected: () => true,
    confirm: async (request) => {
      asked.push(request.title);
      return options.confirm ?? true;
    },
    changed: (moves) => {
      latest = moves;
      const step = moves[0]?.step;
      if (step && step !== steps.at(-1)) steps.push(step);
    },
    retryDelaysMs: Array.from({ length: options.retries ?? 0 }, () => 1),
    checkTimeoutMs: 200,
    pollMs: 1,
  });
  return { made, asked, steps, moves: () => latest };
}

const input: MoveStart = {
  threadId: CHAT,
  from: HERE,
  to: THERE,
  files: [],
  agent: { provider: "codex", permissionMode: "supervised" },
  memory: true,
};
const settled = async (moves: () => MoveProgress[]) => {
  await expect
    .poll(() => moves()[0], { interval: 2 })
    .toSatisfy(
      (move: MoveProgress | undefined) => move !== undefined && (moveEnded(move.step) || move.message !== undefined),
    );
  return moves()[0] as MoveProgress;
};

describe("moving a chat between two machines", () => {
  it("lets go here, goes live there, and asks about a new machine only once", async () => {
    const on = world();
    const { made, asked, steps, moves } = coordinator(on);
    await made.start(input);
    expect(await settled(moves)).toMatchObject({ step: "done", nextThreadId: NEXT });
    expect(steps).toEqual(["waiting", "packing", "sending", "preparing", "handing-over", "done"]);
    expect([on.source.state, on.target.stage, on.state.maxLive]).toEqual(["departed", "live", 1]);
    expect(on.target.written).toBe(3);
    expect(new MoveJournal(join(dir, "moves.json")).list()).toEqual([]);

    const again = world();
    const second = coordinator(again);
    await second.made.start(input);
    await settled(second.moves);
    expect([asked.length, second.asked.length]).toEqual([1, 0]);
  });

  it("sends nothing when the person says no", async () => {
    const on = world();
    const { made } = coordinator(on, { confirm: false });
    expect(await made.start(input)).toBeUndefined();
    expect([on.state.requests, made.list()]).toEqual([0, []]);
  });

  it("goes on by itself after any one request or answer is lost", async () => {
    const whole = world();
    const first = coordinator(whole);
    await first.made.start(input);
    await settled(first.moves);
    for (let at = 1; at <= whole.state.requests; at += 1) {
      for (const when of ["before", "after"] as const) {
        const on = world();
        on.state.fault = { at, when };
        const { made, moves } = coordinator(on, { retries: 2 });
        await made.start(input);
        const label = `${when} request ${at}`;
        expect((await settled(moves)).step, label).toBe("done");
        expect([on.source.state, on.target.stage, on.state.maxLive], label).toEqual(["departed", "live", 1]);
      }
    }
  });

  it("leaves one live copy after ZLI stops at any step and starts again", async () => {
    const whole = world();
    const first = coordinator(whole);
    await first.made.start(input);
    await settled(first.moves);
    const total = whole.state.requests;
    for (let at = 1; at <= total; at += 1) {
      for (const when of ["before", "after"] as const) {
        await rm(join(dir, "moves.json"), { force: true });
        const on = world();
        const label = `${when} request ${at}`;
        // From this request on nothing gets through, as when ZLI is killed: not even its own cleaning up.
        const stopped = { ...on.machines };
        for (const id of [HERE, THERE]) {
          const { command } = on.machines[id] as MoveMachine;
          stopped[id] = {
            ...(on.machines[id] as MoveMachine),
            command: async (request) => {
              if (on.state.requests >= at) throw new Error("stopped");
              if (on.state.requests + 1 === at && when === "before") {
                on.state.requests += 1;
                throw new Error("stopped");
              }
              const answer = await command(request);
              if (on.state.requests >= at) throw new Error("stopped");
              return answer;
            },
          };
        }
        const before = coordinator({ ...on, machines: stopped });
        await before.made.start(input);
        await settled(before.moves);
        expect(on.live(), `${label}, stopped`).toBeLessThanOrEqual(1);

        const after = coordinator(on);
        await after.made.recover();
        expect(on.live(), label).toBe(1);
        expect(on.state.maxLive, label).toBe(1);
        // Either it is all there, or it is all here with nothing left behind.
        expect([on.source.state, on.target.stage], label).toEqual(
          on.source.state === "departed" ? ["departed", "live"] : ["here", "none"],
        );
        expect(new MoveJournal(join(dir, "moves.json")).list(), label).toEqual([]);
      }
    }
  });

  it("gives the chat back when the other machine cannot take it", async () => {
    const on = world();
    on.state.refuse = { type: "machine.move.activate", message: "The project could not be added." };
    const { made, moves } = coordinator(on);
    await made.start(input);
    expect(await settled(moves)).toMatchObject({ step: "failed", message: expect.stringContaining("stayed where") });
    expect([on.source.state, on.target.stage]).toEqual(["here", "none"]);
  });

  it("waits for the turn to end, and can be cancelled while it waits", async () => {
    const on = world();
    on.source.status = "working";
    const { made, moves } = coordinator(on);
    const move = await made.start(input);
    await expect(made.start(input)).rejects.toThrow("already moving to There");
    // The chat is held from the start, so no other turn begins, and nothing is read or sent yet.
    await expect.poll(() => on.source.state).toBe("waiting");
    expect(on.state.log).toEqual(["machine.move.lock"]);
    made.cancel(move?.moveId ?? "");
    expect((await settled(moves)).step).toBe("cancelled");
    expect([on.source.state, on.target.stage]).toEqual(["here", "none"]);
  });

  it("lets the other machine start on files it has, only after the person started the move", async () => {
    const on = world();
    const { made, moves } = coordinator(on);
    await made.check(input);
    expect(on.state.log).not.toContain("machine.move.ready");
    on.state.refuse = { type: "machine.move.ready", message: "An older ZLI does not know this." };
    await made.start({ ...input, projectId: "p1" as never });
    expect((await settled(moves)).step).toBe("done");
    expect(on.state.log.filter((type) => type === "machine.move.ready")).toHaveLength(1);
  });

  it("goes on by itself once the turn ends", async () => {
    const on = world();
    on.source.status = "working";
    const { made, moves } = coordinator(on);
    await made.start(input);
    await expect.poll(() => on.source.state).toBe("waiting");
    on.source.status = "idle";
    expect((await settled(moves)).step).toBe("done");
  });

  it("sends nothing to a machine without the space for it", async () => {
    const on = world();
    on.state.freeBytes = 1_000;
    const { made, moves } = coordinator(on);
    await made.start(input);
    expect((await settled(moves)).message).toContain("free disk space");
    expect([on.source.state, on.target.written]).toEqual(["here", 0]);
  });

  it("frees the chat here when the other machine is removed", async () => {
    const on = world();
    on.source.state = "locked";
    const journal = new MoveJournal(join(dir, "moves.json"));
    await journal.put({ ...input, moveId: randomUUID() as never, toLabel: "There", phase: "moving", undo: [] });
    const { made } = coordinator(on);
    await made.forget(THERE);
    expect([on.source.state, made.list()[0]?.step]).toEqual(["here", "failed"]);
  });

  it("finds the chat where it went, and says when it is not there", async () => {
    const on = world();
    const { made } = coordinator(on);
    await expect(made.find(randomUUID(), THERE)).rejects.toThrow("There does not have this chat");
    on.target.stage = "live";
    expect(await made.find(randomUUID(), THERE)).toBe(NEXT);
  });

  it("says an older ZLI may be why a machine does not answer", async () => {
    const on = world();
    (on.machines[HERE] as MoveMachine).command = () => new Promise(() => undefined);
    await expect(coordinator(on).made.check({ threadId: CHAT, from: HERE, to: THERE })).rejects.toThrow("older");
  });
});

describe("what stops a chat", () => {
  const source = {
    project: { name: "app", rootCommit: COMMIT },
    platform: "linux",
    branch: "main",
    agent: input.agent,
    changedFiles: 0,
    messages: 0,
    attachments: 0,
    queued: 0,
    memory: false,
    ignored: [],
    leftOut: [],
    commits: [],
    windowsUnsafe: ["aux.c", "a:b"],
    caseClashes: ["Read.me"],
    blockers: ["In a huddle."],
  };
  it.each([
    ["linux", 1],
    ["darwin", 2],
    ["win32", 3],
  ])("on %s", (platform, count) => {
    expect(moveProblems(source, { platform, projects: [], have: {} }, "There")).toHaveLength(count);
  });
});
