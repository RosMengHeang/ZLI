import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { RuntimeProjection, SandboxStart, SandboxStartInput } from "@zli-v2/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { KeychainCodec } from "../../security/secretsKey.js";
import { hashCommands } from "./detectSetup.js";
import { SandboxConnectionStore } from "./SandboxConnectionStore.js";
import type { ProjectSpec } from "./SandboxPlanner.js";
import type { SetupMachineLink } from "./SandboxSetups.js";
import { SandboxStarter } from "./SandboxStarter.js";

const MACHINE = "3f0e7a52-6b1c-4a59-9a0d-0c8f0f7d1a11";
const TREE = "7d0c2f0e-8d0b-4c35-9a53-2c3a4d1c5b10";
const PROJECT = "2f0b7a52-6b1c-4a59-9a0d-0c8f0f7d1a22";
const START = "5b1b6f6e-6a53-4b8e-9c53-0d6f1d1f2a77";

const codec = {
  available: async () => true,
  encrypt: async (value: string) => Buffer.from([...value].reverse().join("")),
  decrypt: async (value: Buffer) => [...value.toString()].reverse().join(""),
} as unknown as KeychainCodec;

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

type Options = {
  installed?: boolean;
  login?: "signed-in" | "signed-out";
  spec?: Partial<ProjectSpec>;
  agree?: boolean;
  fail?: (script: string) => boolean;
  setup?: Record<string, unknown>;
  create?: (input: { copyId?: string }) => void;
};

function harness(options: Options = {}) {
  const folder = mkdtempSync(join(tmpdir(), "zli-start-"));
  folders.push(folder);
  const file = join(folder, "connections.json");
  const connections = new SandboxConnectionStore(file, codec);
  const scripts: string[] = [];
  const commands: { type: string; [key: string]: unknown }[] = [];
  const created: { copyId?: string }[] = [];
  const order: string[] = [];
  let installed = options.installed ?? true;
  let connected = false;
  let latest: SandboxStart | undefined;
  const threads: { threadId: string }[] = [];
  const worktree = {
    worktreeId: TREE,
    projectId: PROJECT,
    path: "/home/me/app",
    status: options.setup ? "bootstrapping" : "ready",
  };
  const setups = options.setup ? [{ worktreeId: TREE, commandsHash: "h", ...options.setup }] : [];
  const machine: SetupMachineLink = {
    provider: "e2b",
    label: "app-1a2b",
    runScript: async (script) => {
      scripts.push(script);
      if (options.fail?.(script))
        return { code: 1, stdout: "zli-setup-failed npm said no-secret-here\n", stderr: "" } as never;
      if (script.includes("install the agent")) installed = true;
      return { code: 0, stdout: `zli-setup-ok${script.includes("env.d") ? " changed" : ""}\n`, stderr: "" } as never;
    },
    command: async ({ command }) => {
      commands.push(command as never);
      if (command.type === "worktree.setup.respond" || command.type === "worktree.setup.continue")
        worktree.status = "ready";
      if (command.type === "thread.start") threads.push({ threadId: command.threadId });
      return {
        accepted: true,
        ...(command.type === "providers.discover"
          ? {
              result: {
                providers: [
                  installed
                    ? {
                        provider: "claude-code",
                        displayName: "Claude Code",
                        status: "found",
                        path: "/bin/claude",
                        models: [{ id: "opus", label: "Opus" }],
                        login: { status: options.login ?? "signed-in" },
                      }
                    : { provider: "claude-code", displayName: "Claude Code", status: "missing" },
                ],
              },
            }
          : {}),
      } as never;
    },
    projection: () => ({ worktrees: [worktree], worktreeSetups: setups, threads }) as unknown as RuntimeProjection,
    restart: async (work) => {
      order.push("stop");
      await work?.();
      order.push("start");
    },
  };
  const confirm = vi.fn(async () => options.agree ?? true);
  const saveCopy = vi.fn(async () => {
    order.push("copy");
    return "copy-1";
  });
  const record = vi.fn(async () => undefined);
  const sendFolder = vi.fn(
    async (_input: unknown): Promise<{ worktreeId: never } | undefined> => ({ worktreeId: TREE as never }),
  );
  const busy: boolean[] = [];
  const starter = new SandboxStarter({
    cloud: {
      confirm,
      create: async (input) => {
        created.push(input);
        options.create?.(input);
        connected = true;
        return { machineId: MACHINE as never };
      },
      reopen: async () => {
        connected = true;
        return { machineId: MACHINE as never };
      },
      saveCopy,
      copyIsGone: (error) => error instanceof Error && error.message === "gone",
    },
    connections,
    planner: {
      folder: () => ({ projectId: "p", name: "My App", path: folder }),
      spec: async () => ({
        key: "octocat/hello",
        repo: "octocat/hello",
        packages: [],
        commands: [],
        secrets: {},
        ...options.spec,
      }),
      worked: () => undefined,
    },
    setups: { record },
    machine: () => (connected ? machine : undefined),
    sendFolder,
    cancelFolder: vi.fn(),
    setWebsites: async () => undefined,
    busy: (_machineId, now) => void busy.push(now),
    fetch: (async (url: string) => ({
      status: 200,
      ok: true,
      text: async () =>
        JSON.stringify(
          new URL(url).pathname === "/user" ? { login: "octocat", id: 7 } : { full_name: "octocat/hello" },
        ),
    })) as never,
    changed: (starts) => {
      latest = starts.at(-1);
    },
    pollMs: 1,
  });
  const input = (patch: Partial<SandboxStartInput> = {}) =>
    ({
      startId: START,
      provider: "e2b",
      worktreeId: TREE,
      agent: { provider: "claude-code", model: "opus", permissionMode: "supervised", accountId: "here" },
      text: "Fix the login\nwith care",
      ...patch,
    }) as SandboxStartInput;
  const ended = () => vi.waitFor(() => expect(latest?.state).not.toBe("running"));
  return {
    starter,
    connections,
    file,
    scripts,
    commands,
    created,
    order,
    confirm,
    saveCopy,
    record,
    sendFolder,
    busy,
    input,
    ended,
    latest: () => latest,
  };
}

const sent = (commands: { type: string }[]) =>
  commands.map(({ type }) => type).filter((type) => type !== "providers.discover");

describe("SandboxStarter", () => {
  it("makes the machine, sends the project, and starts the chat with the picked agent", async () => {
    const run = harness();
    await run.starter.start(run.input());
    await run.ended();
    expect(run.latest()).toMatchObject({ state: "done", step: "chat", title: "Fix the login", machineId: MACHINE });
    expect(sent(run.commands)).toEqual(["project.agents", "thread.start", "thread.queue"]);
    const [start, queue] = run.commands.filter(({ type }) => type.startsWith("thread."));
    expect(start).toMatchObject({
      provider: "claude-code",
      model: "opus",
      permissionMode: "supervised",
      cwd: "/home/me/app",
    });
    expect(start).not.toHaveProperty("accountId");
    expect(queue).toMatchObject({ text: "Fix the login\nwith care", threadId: start?.threadId });
    expect(run.starter.arrival(START)).toEqual({ machineId: MACHINE, show: { threadId: start?.threadId } });
    expect(run.busy.at(-1)).toBe(false);
  });

  it("asks once for a service, and makes nothing when the person says no", async () => {
    const no = harness({ agree: false });
    await expect(no.starter.start(no.input())).rejects.toThrow("cancelled");
    expect(no.created).toEqual([]);
    expect(no.starter.list()).toEqual([]);

    const yes = harness();
    await yes.starter.start(yes.input());
    await yes.ended();
    await yes.starter.start(yes.input({ startId: "6b1b6f6e-6a53-4b8e-9c53-0d6f1d1f2a77" as never }));
    await yes.ended();
    expect(yes.confirm).toHaveBeenCalledTimes(1);
  });

  it("saves the copy while the machine has no sign-in, secret, or code, and uses it next time", async () => {
    const run = harness({ installed: false, spec: { secrets: { DB: "db-secret" } } });
    await run.connections.saveSignIn({ agent: "claude-code", secret: "sk-ant-oat01-abcd" });
    await run.starter.start(run.input());
    await run.ended();
    expect(run.latest()?.state).toBe("done");
    expect(run.order.slice(0, 3)).toEqual(["stop", "copy", "start"]);
    const forgets = run.scripts.findIndex((script) => script.includes("Could not clear ZLI"));
    const signsIn = run.scripts.findIndex((script) => script.includes("CLAUDE_CODE_OAUTH_TOKEN"));
    const secrets = run.scripts.findIndex((script) => script.includes("db-secret"));
    expect(forgets).toBeGreaterThanOrEqual(0);
    expect(forgets).toBeLessThan(signsIn);
    expect(forgets).toBeLessThan(secrets);
    await run.starter.start(run.input({ startId: "6b1b6f6e-6a53-4b8e-9c53-0d6f1d1f2a77" as never }));
    await vi.waitFor(() => expect(run.created.at(-1)?.copyId).toBe("copy-1"));
  });

  it("goes on without a copy the service no longer has, and forgets it", async () => {
    const run = harness({
      create: ({ copyId }) => {
        if (copyId) throw new Error("gone");
      },
    });
    await run.connections.addCopy({
      provider: "e2b",
      copyId: "old",
      agent: "claude-code",
      createdAt: "2026-12-01T00:00:00.000Z",
    });
    await run.starter.start(run.input());
    await run.ended();
    expect(run.latest()?.state).toBe("done");
    expect(run.connections.shown().copies).toEqual([]);
  });

  it("sends only the picked agent's sign-in, and keeps every secret out of what the window sees", async () => {
    const run = harness({
      spec: { commands: ["npm ci"], secrets: { KEY: "no-secret-here" } },
      fail: (script) => script.includes("npm ci"),
    });
    await run.connections.saveSignIn({ agent: "claude-code", secret: "sk-ant-api-claude" });
    await run.connections.saveSignIn({ agent: "codex", secret: "sk-codex-other" });
    await run.starter.start(run.input());
    await run.ended();
    expect(run.scripts.join("\n")).toContain("ANTHROPIC_API_KEY");
    expect(run.scripts.join("\n")).not.toContain("sk-codex-other");
    expect(run.latest()).toMatchObject({ state: "failed", step: "setup", canSkip: true });
    expect(JSON.stringify(run.starter.list())).not.toContain("no-secret-here");
    expect(readFileSync(run.file, "utf8")).not.toContain("sk-ant-api-claude");
    expect(sent(run.commands)).toEqual([]);

    run.starter.retry(START, { skipSetup: true });
    await run.ended();
    expect(run.latest()?.state).toBe("done");
    expect(run.created).toHaveLength(1);
    expect(run.sendFolder).toHaveBeenCalledTimes(1);
    expect(run.record).not.toHaveBeenCalledWith(MACHINE, expect.objectContaining({ outcome: "done" }));
  });

  it("does not start a signed-out agent, and hands the message to the sandbox once", async () => {
    const run = harness({ login: "signed-out" });
    await run.starter.start(run.input());
    await run.ended();
    expect(run.latest()).toMatchObject({ state: "needs-you", step: "chat" });
    expect(sent(run.commands)).toEqual([]);
    expect(run.starter.arrival(START)).toMatchObject({
      show: { draft: { worktreeId: TREE, text: "Fix the login\nwith care", agent: { provider: "claude-code" } } },
    });
    run.starter.opened(START);
    expect(run.starter.list()).toEqual([]);
  });

  it("never picks another model when the wanted one is not offered there", async () => {
    const run = harness();
    await run.starter.start(
      run.input({ agent: { provider: "claude-code", model: "other", permissionMode: "supervised" } as never }),
    );
    await run.ended();
    expect(run.latest()?.message).toContain("other is not offered there");
    expect(sent(run.commands)).toEqual([]);
  });

  it("runs zli.json commands only when the person saw exactly those", async () => {
    const setup = { status: "waiting", commands: ["make deps"], commandIndex: null };
    const unseen = harness({ setup });
    await unseen.starter.start(unseen.input());
    await unseen.ended();
    expect(unseen.latest()).toMatchObject({ state: "needs-you", step: "setup" });
    expect(sent(unseen.commands)).toEqual([]);
    // The message stays here, since trying again sends it.
    expect(unseen.starter.arrival(START)).toMatchObject({ show: { draft: { text: "" } } });

    const seen = harness({ setup });
    await seen.connections.agreeToCommands(hashCommands(["make deps"]));
    await seen.starter.start(seen.input());
    await seen.ended();
    expect(sent(seen.commands)).toEqual(["worktree.setup.respond", "project.agents", "thread.start", "thread.queue"]);
  });

  it("stops after the step it is in, and says the sandbox is still there", async () => {
    const run = harness();
    run.sendFolder.mockImplementation(async () => {
      run.starter.cancel(START);
      return undefined;
    });
    await run.starter.start(run.input());
    await run.ended();
    expect(run.latest()?.state).toBe("cancelled");
    expect(run.latest()?.message).toContain("is in your list of machines");
    expect(run.starter.text(START)).toBe("Fix the login\nwith care");
    expect(sent(run.commands)).toEqual([]);
  });

  it("forgets a start whose sandbox was removed", async () => {
    const run = harness({ login: "signed-out" });
    await run.starter.start(run.input());
    await run.ended();
    run.starter.forget(MACHINE);
    expect(run.starter.list()).toEqual([]);
  });
});
