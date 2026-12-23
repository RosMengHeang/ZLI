import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CommandId,
  type EnvironmentDescriptor,
  EnvironmentId,
  ProjectId,
  type TerminalId,
  WorktreeId,
} from "@zli-v2/contracts";
import { afterEach, describe, expect, it } from "vitest";

import { Database } from "../db/Database.js";
import { GitProcess } from "../git/GitProcess.js";
import { Engine } from "../orchestration/Engine.js";
import { setupShell, WorktreeSetupRunner } from "./WorktreeSetup.js";
import { setupCommandsHash } from "./zliConfig.js";

const environment: EnvironmentDescriptor = {
  environmentId: EnvironmentId.parse("00000000-0000-4000-8000-000000000401"),
  label: "Setup test environment",
  protocolVersion: 1,
  capabilities: { eventReplay: true, worktrees: true },
};
const cleanups: Array<() => unknown> = [];
let commandCounter = 0;

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function command(input: Parameters<Engine["dispatch"]>[0]["command"]) {
  commandCounter += 1;
  return {
    protocolVersion: 1 as const,
    commandId: CommandId.parse(`00000000-0000-4000-9000-${String(commandCounter).padStart(12, "0")}`),
    command: input,
  };
}

/** Exits every setup terminal with the code mapped from its command, or 0. */
function fakeTerminals(engine: Engine, exitCodes: Record<string, number> = {}) {
  const listeners = new Set<(terminalId: TerminalId, event: { code: number; signal: number | null }) => void>();
  const started: string[] = [];
  const unsubscribe = engine.subscribe((envelope) => {
    const event = envelope.event;
    if (event.type !== "terminal.create.requested") return;
    const script = event.args?.at(-1) ?? "";
    started.push(script);
    setTimeout(() => {
      for (const listener of listeners)
        listener(event.terminal.terminalId, { code: exitCodes[script] ?? 0, signal: null });
    }, 0);
  });
  cleanups.push(unsubscribe);
  return {
    started,
    service: {
      subscribeExit(listener: (terminalId: TerminalId, event: { code: number; signal: number | null }) => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  };
}

async function setupFixture(config: unknown) {
  const root = await mkdtemp(join(tmpdir(), "zli-setup-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const repoPath = join(root, "repo");
  const worktreePath = join(root, "worktree");
  await mkdir(repoPath);
  await mkdir(worktreePath);
  await writeFile(join(repoPath, "zli.json"), typeof config === "string" ? config : JSON.stringify(config));
  const database = new Database({ path: ":memory:" });
  cleanups.push(() => database.close());
  const engine = new Engine({ database, environment });
  const project = await engine.dispatchPromise(command({ type: "project.register", path: repoPath }));
  const projectId = ProjectId.parse(project.result?.projectId ?? "");
  const worktreeId = WorktreeId.parse("00000000-0000-4000-8000-000000000411");
  await engine.dispatchPromise(
    command({ type: "worktree.import", worktreeId, projectId, path: worktreePath, branch: "feature" }),
  );
  return { engine, repoPath, worktreePath, projectId, worktreeId };
}

function startRunner(engine: Engine, terminals: ReturnType<typeof fakeTerminals>, approvalTimeoutMs?: number) {
  const runner = new WorktreeSetupRunner(
    engine,
    terminals.service,
    "linux",
    approvalTimeoutMs === undefined ? {} : { approvalTimeoutMs },
  );
  cleanups.push(() => runner.stop());
  return runner;
}

async function setupOf(engine: Engine, worktreeId: string) {
  return (await engine.projection()).worktreeSetups?.find((setup) => setup.worktreeId === worktreeId);
}

async function until(check: () => Promise<boolean>) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Timed out waiting for the setup state.");
}

describe("worktree setup", () => {
  it("copies a subfolder project's files to the same folder of the worktree", async () => {
    const fixture = await setupFixture({ version: 1, worktree: { copy: [".env"] } });
    await writeFile(join(fixture.repoPath, ".env"), "KEY=1\n");
    // Makes "repo" a folder of a larger repository.
    await new GitProcess().run(["init", "--quiet"], { cwd: join(fixture.repoPath, "..") });
    const runner = startRunner(fixture.engine, fakeTerminals(fixture.engine));
    await runner.run({ ...fixture, signal: new AbortController().signal });
    await expect(readFile(join(fixture.worktreePath, "repo", ".env"), "utf8")).resolves.toBe("KEY=1\n");
    await expect(readFile(join(fixture.worktreePath, ".env"))).rejects.toThrow();
  });

  it("copies files, waits for approval, then runs each command in its own terminal", async () => {
    const fixture = await setupFixture({ version: 1, worktree: { copy: [".env"], setup: ["echo one", "echo two"] } });
    await writeFile(join(fixture.repoPath, ".env"), "KEY=1\n");
    const terminals = fakeTerminals(fixture.engine);
    const runner = startRunner(fixture.engine, terminals);
    const controller = new AbortController();

    const run = runner.run({ ...fixture, signal: controller.signal });
    await until(async () => (await setupOf(fixture.engine, fixture.worktreeId))?.status === "waiting");
    const waiting = await setupOf(fixture.engine, fixture.worktreeId);
    expect(waiting).toMatchObject({ copied: [".env"], commands: ["echo one", "echo two"] });
    expect(terminals.started).toEqual([]);

    const answer = await fixture.engine.dispatchPromise(
      command({
        type: "worktree.setup.respond",
        worktreeId: fixture.worktreeId,
        commandsHash: waiting?.commandsHash ?? "",
        decision: "run-once",
      }),
    );
    expect(answer.status).toBe("accepted");
    await run;

    expect(terminals.started).toEqual(["echo one", "echo two"]);
    expect(await setupOf(fixture.engine, fixture.worktreeId)).toMatchObject({ status: "succeeded" });
    await expect(readFile(join(fixture.worktreePath, ".env"), "utf8")).resolves.toBe("KEY=1\n");
    expect((await fixture.engine.projection()).setupTrust ?? []).toEqual([]);
    const titles = (await fixture.engine.projection()).terminals.map((terminal) => terminal.title);
    expect(titles).toEqual(["Setup 1/2", "Setup 2/2"]);
  });

  it("remembers 'always' for the exact command list and asks again when it changes", async () => {
    const fixture = await setupFixture({ version: 1, worktree: { setup: ["make"] } });
    const terminals = fakeTerminals(fixture.engine);
    const runner = startRunner(fixture.engine, terminals);
    const signal = new AbortController().signal;

    const first = runner.run({ ...fixture, signal });
    await until(async () => (await setupOf(fixture.engine, fixture.worktreeId))?.status === "waiting");
    await fixture.engine.dispatchPromise(
      command({
        type: "worktree.setup.respond",
        worktreeId: fixture.worktreeId,
        commandsHash: setupCommandsHash(["make"]),
        decision: "always",
      }),
    );
    await first;
    expect((await fixture.engine.projection()).setupTrust).toMatchObject([
      { projectId: fixture.projectId, commandsHash: setupCommandsHash(["make"]) },
    ]);

    await runner.run({ ...fixture, signal });
    expect(terminals.started).toEqual(["make", "make"]);

    await writeFile(
      join(fixture.repoPath, "zli.json"),
      JSON.stringify({ version: 1, worktree: { setup: ["make all"] } }),
    );
    const changed = runner.run({ ...fixture, signal });
    await until(async () => (await setupOf(fixture.engine, fixture.worktreeId))?.status === "waiting");
    const stale = await fixture.engine.dispatchPromise(
      command({
        type: "worktree.setup.respond",
        worktreeId: fixture.worktreeId,
        commandsHash: setupCommandsHash(["make"]),
        decision: "always",
      }),
    );
    expect(stale.status).toBe("rejected");
    await fixture.engine.dispatchPromise(
      command({
        type: "worktree.setup.respond",
        worktreeId: fixture.worktreeId,
        commandsHash: setupCommandsHash(["make all"]),
        decision: "skip",
      }),
    );
    await changed;
    expect(await setupOf(fixture.engine, fixture.worktreeId)).toMatchObject({ status: "skipped" });
    expect(terminals.started).toEqual(["make", "make"]);
  });

  it("stops at the first failing command and names it with its exit code", async () => {
    const fixture = await setupFixture({ version: 1, worktree: { setup: ["ok", "broken", "never"] } });
    const terminals = fakeTerminals(fixture.engine, { broken: 3 });
    const runner = startRunner(fixture.engine, terminals);
    const hash = setupCommandsHash(["ok", "broken", "never"]);
    const first = runner.run({ ...fixture, signal: new AbortController().signal });
    await until(async () => (await setupOf(fixture.engine, fixture.worktreeId))?.status === "waiting");
    await fixture.engine.dispatchPromise(
      command({
        type: "worktree.setup.respond",
        worktreeId: fixture.worktreeId,
        commandsHash: hash,
        decision: "run-once",
      }),
    );
    await first;

    expect(terminals.started).toEqual(["ok", "broken"]);
    expect(await setupOf(fixture.engine, fixture.worktreeId)).toMatchObject({
      status: "failed",
      commandIndex: 1,
      exitCode: 3,
      errorMessage: "Setup command 2 of 3 exited with code 3: broken",
    });
  });

  it("reports an invalid zli.json without blocking or running anything", async () => {
    const fixture = await setupFixture({ version: 1, worktree: { setup: "make" } });
    const terminals = fakeTerminals(fixture.engine);
    const runner = startRunner(fixture.engine, terminals);

    await runner.run({ ...fixture, signal: new AbortController().signal });

    const setup = await setupOf(fixture.engine, fixture.worktreeId);
    expect(setup?.status).toBe("invalid");
    expect(setup?.errorMessage).toContain("worktree.setup");
    expect(terminals.started).toEqual([]);
  });

  it.each(["waiting", "running"])("leaves %s setup recoverable when the runtime stops", async (status) => {
    const fixture = await setupFixture({ version: 1, worktree: { setup: ["make"] } });
    const runner = new WorktreeSetupRunner(fixture.engine, { subscribeExit: () => () => {} });
    cleanups.push(() => runner.stop());
    const run = runner.run({ ...fixture, signal: new AbortController().signal });
    await until(async () => (await setupOf(fixture.engine, fixture.worktreeId))?.status === "waiting");
    if (status === "running") {
      await fixture.engine.dispatchPromise(
        command({
          type: "worktree.setup.respond",
          worktreeId: fixture.worktreeId,
          commandsHash: setupCommandsHash(["make"]),
          decision: "run-once",
        }),
      );
      await until(async () => (await fixture.engine.projection()).terminals.length === 1);
    }
    runner.stop();
    await expect(run).resolves.toBeUndefined();
    expect((await setupOf(fixture.engine, fixture.worktreeId))?.status).toBe(status);
    const next = startRunner(fixture.engine, fakeTerminals(fixture.engine));
    await next.reconcile();
    expect((await setupOf(fixture.engine, fixture.worktreeId))?.status).toBe(
      status === "running" ? "interrupted" : "waiting",
    );
  });

  it("gives up waiting when the worktree is cancelled", async () => {
    const fixture = await setupFixture({ version: 1, worktree: { setup: ["make"] } });
    const runner = startRunner(fixture.engine, fakeTerminals(fixture.engine));
    const controller = new AbortController();

    const run = runner.run({ ...fixture, signal: controller.signal });
    await until(async () => (await setupOf(fixture.engine, fixture.worktreeId))?.status === "waiting");
    controller.abort();

    await expect(run).rejects.toMatchObject({ name: "AbortError" });
  });

  it("skips the commands when nobody answers the approval in time", async () => {
    const fixture = await setupFixture({ version: 1, worktree: { setup: ["make"] } });
    const terminals = fakeTerminals(fixture.engine);
    const runner = startRunner(fixture.engine, terminals, 20);

    await runner.run({ ...fixture, signal: new AbortController().signal });

    const setup = await setupOf(fixture.engine, fixture.worktreeId);
    expect(setup?.status).toBe("skipped");
    expect(setup?.errorMessage).toContain("nobody approved");
    expect(terminals.started).toEqual([]);
    const late = await fixture.engine.dispatchPromise(
      command({
        type: "worktree.setup.respond",
        worktreeId: fixture.worktreeId,
        commandsHash: setup?.commandsHash ?? "",
        decision: "run-once",
      }),
    );
    expect(late.status).toBe("rejected");
  });

  it("retries from the failed step without rerunning commands that already succeeded", async () => {
    const fixture = await setupFixture({
      version: 1,
      worktree: { copy: [".env"], setup: ["step1", "step2", "step3"] },
    });
    await writeFile(join(fixture.repoPath, ".env"), "KEY=1\n", "utf8");
    const exitCodes: Record<string, number> = { step2: 3 };
    const terminals = fakeTerminals(fixture.engine, exitCodes);
    const runner = startRunner(fixture.engine, terminals);

    const run = runner.run({ ...fixture, signal: new AbortController().signal });
    await until(async () => (await setupOf(fixture.engine, fixture.worktreeId))?.status === "waiting");
    const waiting = await setupOf(fixture.engine, fixture.worktreeId);
    await fixture.engine.dispatchPromise(
      command({
        type: "worktree.setup.respond",
        worktreeId: fixture.worktreeId,
        commandsHash: waiting?.commandsHash ?? "",
        decision: "run-once",
      }),
    );
    await run;

    const failed = await setupOf(fixture.engine, fixture.worktreeId);
    expect(failed).toMatchObject({
      status: "failed",
      copyDone: true,
      completedCommands: 1,
      commandIndex: 1,
      exitCode: 3,
    });
    expect(terminals.started).toEqual(["step1", "step2"]);

    // Fix step2 and retry: resumes at step2 (index 1) without rerunning step1 or re-asking approval.
    exitCodes.step2 = 0;
    const retryReceipt = await fixture.engine.dispatchPromise(
      command({ type: "worktree.setup.retry", worktreeId: fixture.worktreeId }),
    );
    expect(retryReceipt.status).toBe("accepted");
    // Duplicate retry while already running is a safe no-op and spawns no extra terminal.
    const duplicate = await fixture.engine.dispatchPromise(
      command({ type: "worktree.setup.retry", worktreeId: fixture.worktreeId }),
    );
    expect(duplicate.status).toBe("accepted");

    await until(async () => (await setupOf(fixture.engine, fixture.worktreeId))?.status === "succeeded");
    expect(terminals.started).toEqual(["step1", "step2", "step2", "step3"]);
  });

  it("supports explicit continue anyway and treats duplicate continue as a no-op", async () => {
    const fixture = await setupFixture({ version: 1, worktree: { setup: ["broken"] } });
    const terminals = fakeTerminals(fixture.engine, { broken: 2 });
    const runner = startRunner(fixture.engine, terminals);

    const run = runner.run({ ...fixture, signal: new AbortController().signal });
    await until(async () => (await setupOf(fixture.engine, fixture.worktreeId))?.status === "waiting");
    const waiting = await setupOf(fixture.engine, fixture.worktreeId);
    await fixture.engine.dispatchPromise(
      command({
        type: "worktree.setup.respond",
        worktreeId: fixture.worktreeId,
        commandsHash: waiting?.commandsHash ?? "",
        decision: "run-once",
      }),
    );
    await run;

    const firstContinue = await fixture.engine.dispatchPromise(
      command({ type: "worktree.setup.continue", worktreeId: fixture.worktreeId }),
    );
    expect(firstContinue.status).toBe("accepted");
    const afterFirst = await setupOf(fixture.engine, fixture.worktreeId);
    expect(afterFirst).toMatchObject({ status: "failed", continued: true });

    const secondContinue = await fixture.engine.dispatchPromise(
      command({ type: "worktree.setup.continue", worktreeId: fixture.worktreeId }),
    );
    expect(secondContinue.status).toBe("accepted");
    expect(terminals.started).toEqual(["broken"]);
  });

  it("keeps pending approval waiting across restart, refreshes changed zli.json, and runs on answer", async () => {
    const fixture = await setupFixture({ version: 1, worktree: { setup: ["make-v2"] } });
    await fixture.engine.dispatchPromise(
      command({ type: "worktree.status", worktreeId: fixture.worktreeId, status: "bootstrapping" }),
    );
    const staleHash = setupCommandsHash(["make-v1"]);
    await fixture.engine.dispatchPromise(
      command({
        type: "worktree.setup",
        setup: {
          worktreeId: fixture.worktreeId,
          projectId: fixture.projectId,
          status: "waiting",
          commands: ["make-v1"],
          commandsHash: staleHash,
          copied: [],
          skipped: [],
          copyDone: true,
          completedCommands: 0,
        },
      }),
    );
    const terminals = fakeTerminals(fixture.engine);
    const runner = startRunner(fixture.engine, terminals);

    await runner.reconcile();

    const projection = await fixture.engine.projection();
    const freshHash = setupCommandsHash(["make-v2"]);
    expect(projection.worktrees[0]?.status).toBe("bootstrapping");
    expect(projection.worktreeSetups?.[0]).toMatchObject({
      status: "waiting",
      commands: ["make-v2"],
      commandsHash: freshHash,
    });
    expect(terminals.started).toEqual([]);

    // Approving the stale hash is rejected.
    const staleAnswer = await fixture.engine.dispatchPromise(
      command({
        type: "worktree.setup.respond",
        worktreeId: fixture.worktreeId,
        commandsHash: staleHash,
        decision: "run-once",
      }),
    );
    expect(staleAnswer.status).toBe("rejected");

    // Approving the refreshed hash runs the command; a duplicate response is rejected.
    const answer = await fixture.engine.dispatchPromise(
      command({
        type: "worktree.setup.respond",
        worktreeId: fixture.worktreeId,
        commandsHash: freshHash,
        decision: "run-once",
      }),
    );
    expect(answer.status).toBe("accepted");
    const duplicate = await fixture.engine.dispatchPromise(
      command({
        type: "worktree.setup.respond",
        worktreeId: fixture.worktreeId,
        commandsHash: freshHash,
        decision: "run-once",
      }),
    );
    expect(duplicate.status).toBe("rejected");

    await until(async () => (await setupOf(fixture.engine, fixture.worktreeId))?.status === "succeeded");
    expect(terminals.started).toEqual(["make-v2"]);
  });

  it("marks running setup as interrupted on restart without rerunning, and asks approval again if commands changed", async () => {
    const fixture = await setupFixture({ version: 1, worktree: { setup: ["step1", "step2-fixed", "step3"] } });
    await fixture.engine.dispatchPromise(
      command({ type: "worktree.status", worktreeId: fixture.worktreeId, status: "bootstrapping" }),
    );
    const oldCommands = ["step1", "step2", "step3"];
    const oldHash = setupCommandsHash(oldCommands);
    await fixture.engine.dispatchPromise(
      command({
        type: "worktree.setup",
        setup: {
          worktreeId: fixture.worktreeId,
          projectId: fixture.projectId,
          status: "running",
          commands: oldCommands,
          commandsHash: oldHash,
          copied: [],
          skipped: [],
          copyDone: true,
          completedCommands: 1,
          approvedHash: oldHash,
          commandIndex: 1,
        },
      }),
    );
    const terminals = fakeTerminals(fixture.engine);
    const runner = startRunner(fixture.engine, terminals);

    await runner.reconcile();

    const afterRestart = await setupOf(fixture.engine, fixture.worktreeId);
    expect(afterRestart).toMatchObject({
      status: "interrupted",
      completedCommands: 1,
      commandIndex: 1,
    });
    expect(terminals.started).toEqual([]);

    // Resuming sees that zli.json changed, so it asks for approval instead of running unapproved commands.
    await fixture.engine.dispatchPromise(command({ type: "worktree.setup.retry", worktreeId: fixture.worktreeId }));
    await until(async () => (await setupOf(fixture.engine, fixture.worktreeId))?.status === "waiting");
    const waiting = await setupOf(fixture.engine, fixture.worktreeId);
    expect(waiting?.completedCommands).toBe(1);
    expect(terminals.started).toEqual([]);

    // After approving the changed commands, ZLI resumes at step2-fixed without rerunning step1.
    await fixture.engine.dispatchPromise(
      command({
        type: "worktree.setup.respond",
        worktreeId: fixture.worktreeId,
        commandsHash: waiting?.commandsHash ?? "",
        decision: "run-once",
      }),
    );
    await until(async () => (await setupOf(fixture.engine, fixture.worktreeId))?.status === "succeeded");
    expect(terminals.started).toEqual(["step2-fixed", "step3"]);
  });

  it("runs commands in a login bash on Unix and cmd.exe on Windows", () => {
    expect(setupShell("pnpm i", "darwin")).toEqual({ shell: "/bin/bash", args: ["-lc", "pnpm i"] });
    expect(setupShell("pnpm i && echo done > log.txt", "win32")).toEqual({
      shell: "cmd.exe",
      args: ["/d", "/s", "/c", '"pnpm i && echo done > log.txt"'],
    });
  });
});
