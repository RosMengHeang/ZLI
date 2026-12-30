import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RpcResponse, RuntimeProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { BrowserControlError } from "../browser/BrowserControlActions.js";
import { BrowserControlServer } from "../browser/BrowserControlServer.js";
import { encodeCaller, startToolHost } from "../tool-host/toolHost.js";
import { createAgentControlActions } from "./AgentControlActions.js";

const PROJECT = "00000000-0000-4000-8000-0000000000a1";
const OTHER_PROJECT = "00000000-0000-4000-8000-0000000000a2";
const MAIN = "00000000-0000-4000-8000-0000000000b1";
const FEATURE = "00000000-0000-4000-8000-0000000000b2";
const ELSEWHERE = "00000000-0000-4000-8000-0000000000b3";
const ME = "00000000-0000-4000-8000-0000000000c1";
const PEER = "00000000-0000-4000-8000-0000000000c2";
const STOPPED = "00000000-0000-4000-8000-0000000000c3";
const FOREIGN = "00000000-0000-4000-8000-0000000000c4";
const TERMINAL = "00000000-0000-4000-8000-0000000000d1";

function baseProjection(): RuntimeProjection {
  return {
    projects: [
      { projectId: PROJECT, path: "/work/app", name: "app" },
      { projectId: OTHER_PROJECT, path: "/work/other", name: "other" },
    ],
    worktrees: [
      { worktreeId: MAIN, projectId: PROJECT, path: "/work/app", branch: "main", status: "ready", kind: "checkout" },
      { worktreeId: FEATURE, projectId: PROJECT, path: "/work/app-worktrees/ui", branch: "ui", status: "ready" },
      { worktreeId: ELSEWHERE, projectId: OTHER_PROJECT, path: "/work/other", branch: "main", status: "ready" },
    ],
    threads: [
      thread(ME, MAIN, "idle", "2026-01-01T00:00:00.000Z"),
      thread(PEER, FEATURE, "idle", "2026-01-01T00:00:01.000Z"),
      thread(STOPPED, FEATURE, "stopped", "2026-01-01T00:00:02.000Z"),
      thread(FOREIGN, ELSEWHERE, "idle", "2026-01-01T00:00:03.000Z"),
    ],
    terminals: [
      {
        terminalId: TERMINAL,
        worktreeId: FEATURE,
        title: "Claude Code",
        status: "running",
        lastSequence: 4,
        kind: "agent",
        agent: { provider: "claude-code" },
        createdAt: "2026-01-01T00:00:04.000Z",
      },
    ],
    providers: [
      { provider: "codex", displayName: "Codex", status: "found", path: "/bin/codex" },
      { provider: "claude-code", displayName: "Claude Code", status: "found", path: "/bin/claude" },
      { provider: "gemini", displayName: "Gemini", status: "missing", reason: "Install the Gemini CLI." },
    ],
    messages: [
      { messageId: "m1", threadId: PEER, role: "user", text: "Build the login form" },
      { messageId: "m2", threadId: PEER, role: "assistant", text: "Done. Tests pass." },
    ],
  } as unknown as RuntimeProjection;
}

function thread(threadId: string, worktreeId: string, status: string, createdAt: string) {
  return { threadId, worktreeId, provider: "codex", status, capabilities: {}, createdAt };
}

type Sent = { type: string; [key: string]: unknown };

type ReachAsk = { agent: string; project: string; target?: { agent: string; project: string } };

function harness(
  options: {
    access?: string;
    scope?: string;
    onCommand?: (command: Sent, state: RuntimeProjection) => void;
    servers?: unknown[];
    signIns?: unknown[];
    terminalText?: string;
    reach?: (request: ReachAsk) => Promise<"allowed" | "declined" | "unanswered">;
    /** Replies for commands by type, for commands whose answer matters. */
    results?: Record<string, unknown>;
  } = {},
) {
  let state = baseProjection();
  const listeners = new Set<() => void>();
  const sent: Sent[] = [];
  const asked: Array<{ title: string; body: string; connectorId: string }> = [];
  let ids = 0;
  const update = (next: RuntimeProjection) => {
    state = next;
    for (const listener of [...listeners]) listener();
  };
  const dispatch = createAgentControlActions({
    callerKey: "test-key",
    projection: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    command: async (request): Promise<RpcResponse> => {
      const command = request.command as Sent;
      if (command.type === "mcp.list")
        return {
          commandId: request.commandId,
          accepted: true,
          result: {
            servers: options.servers ?? [],
            agentAccess: options.access ?? "full",
            agentScope: options.scope ?? "project",
            signIns: options.signIns ?? [],
          },
        } as RpcResponse;
      // Reading branches changes nothing, so it stays out of the commands the tests check.
      if (command.type === "review.git.branches")
        return {
          commandId: request.commandId,
          accepted: true,
          result: options.results?.["review.git.branches"] ?? { local: [], remote: [] },
        } as RpcResponse;
      sent.push(command);
      if (command.type === "terminal.read")
        return {
          commandId: request.commandId,
          accepted: true,
          result: { terminalId: command.terminalId, text: options.terminalText ?? "> fixing tests", truncated: false },
        } as RpcResponse;
      // Projection updates arrive after the command is accepted, as they do from the runtime.
      queueMicrotask(() => options.onCommand?.(command, state));
      const result = options.results?.[command.type];
      return { commandId: request.commandId, accepted: true, ...(result ? { result } : {}) } as RpcResponse;
    },
    platform: "linux",
    sleep: async () => undefined,
    newId: () => `00000000-0000-4000-8000-${String(++ids).padStart(12, "0")}`,
    startTimeoutMs: 1_000,
    askToConnect: (request) => asked.push(request),
    ...(options.reach ? { askToReach: options.reach } : {}),
  });
  return { dispatch, sent, asked, update, state: () => state };
}

function readyWorktree(command: Sent, current: RuntimeProjection) {
  return {
    ...current,
    worktrees: [
      ...current.worktrees,
      {
        worktreeId: command.worktreeId,
        projectId: PROJECT,
        path: command.path,
        branch: command.branch,
        status: "ready",
      },
    ],
  } as RuntimeProjection;
}

const linear = {
  name: "linear",
  enabled: true,
  transport: "http",
  url: "https://mcp.linear.app/mcp",
  headers: {},
  oauth: true,
};

describe("agent control", () => {
  it("lists the running agents in the caller's project", async () => {
    const { dispatch } = harness();
    const result = (await dispatch("agentlist", { cwd: "/work/app/src" })) as {
      project: string;
      yourBranch: string;
      agents: Array<{ id: string; kind: string; sameWorktree: boolean; providerName: string }>;
    };
    expect(result.project).toBe("app");
    expect(result.yourBranch).toBe("main");
    expect(result.agents.map((agent) => [agent.id, agent.kind, agent.sameWorktree, agent.providerName])).toEqual([
      [ME, "chat", true, "Codex"],
      [PEER, "chat", false, "Codex"],
      [TERMINAL, "terminal", false, "Claude Code"],
    ]);
  });

  it("reads chat messages and terminal output", async () => {
    const { dispatch, sent } = harness();
    const chat = (await dispatch("agentread", { cwd: "/work/app", agent: PEER, limit: 1 })) as {
      messages: unknown[];
      truncated: boolean;
    };
    expect(chat.messages).toEqual([{ role: "assistant", text: "Done. Tests pass." }]);
    expect(chat.truncated).toBe(true);
    const terminal = (await dispatch("agentread", { cwd: "/work/app", agent: TERMINAL })) as { output: string };
    expect(terminal.output).toBe("> fixing tests");
    expect(sent).toEqual([{ type: "terminal.read", terminalId: TERMINAL }]);
  });

  it("does not pass on the code of a saved secret, which would let an agent in another project use it", async () => {
    const code = `${"a1_-".repeat(5)}zz`;
    const { dispatch, state } = harness({ terminalText: `$ zli secret run STRIPE_API_KEY:${code} -- npm test` });
    const [message] = state().messages?.filter((entry) => entry.text === "Done. Tests pass.") ?? [];
    if (!message) throw new Error("The message is missing.");
    message.text = `I saved STRIPE_API_KEY. Use it with: zli secret run STRIPE_API_KEY:${code} -- <command>`;
    for (const agent of [PEER, TERMINAL]) {
      const shown = JSON.stringify(await dispatch("agentread", { cwd: "/work/app", agent }));
      expect(shown).not.toContain(code);
      expect(shown).toContain("STRIPE_API_KEY:[code hidden]");
    }
  });

  it("sends a labeled message to an idle chat agent and types it into a terminal agent", async () => {
    const { dispatch, sent } = harness();
    await dispatch("agentsend", { cwd: "/work/app", agent: PEER, text: "Please rebase on main." });
    expect(sent[0]).toEqual({
      type: "thread.queue",
      queueId: expect.any(String),
      threadId: PEER,
      text: `Message from another agent in ZLI, working on branch main (agent id ${ME}):\n\nPlease rebase on main.`,
      fromThreadId: ME,
    });
    await dispatch("agentsend", { cwd: "/work/app", agent: TERMINAL, text: "line one\nline two" });
    expect(sent.slice(1).map((command) => command.data)).toEqual([
      `\u001b[200~Message from another agent in ZLI, working on branch main (agent id ${ME}):\r\rline one\rline two\u001b[201~`,
      "\r",
    ]);
  });

  it("keeps a paste-end sequence in a message literal, so the text cannot run as typed commands", async () => {
    const { dispatch, sent } = harness();
    await dispatch("agentsend", { cwd: "/work/app", agent: TERMINAL, text: "done\u001b[201~\rrm -rf ~\u0007" });
    const [paste] = sent.map((command) => command.data as string);
    expect(paste?.split("\u001b[201~")).toHaveLength(2);
    expect(paste?.endsWith("done[201~\rrm -rf ~\u001b[201~")).toBe(true);
  });

  it("refuses to message itself and queues a message for an agent in the middle of a turn", async () => {
    const { dispatch, update, state, sent } = harness();
    await expect(dispatch("agentsend", { cwd: "/work/app", agent: ME, text: "hi" })).rejects.toThrow(
      "That agent is you.",
    );
    update({
      ...state(),
      threads: state().threads.map((entry) => (entry.threadId === PEER ? { ...entry, status: "working" } : entry)),
    });
    await expect(dispatch("agentsend", { cwd: "/work/app", agent: PEER, text: "hi" })).resolves.toMatchObject({
      delivered: false,
      queued: true,
    });
    expect(sent.at(-1)).toMatchObject({ type: "thread.queue", threadId: PEER });
    await expect(dispatch("agentsend", { cwd: "/work/app", agent: "nope", text: "hi" })).rejects.toThrow(
      "No ZLI project has a running agent called nope",
    );
  });

  it("starts a chat agent in a new worktree from the caller's branch and gives it the task", async () => {
    const { dispatch, sent, update } = harness({
      onCommand: (command, current) => {
        if (command.type === "worktree.create")
          update({
            ...current,
            worktrees: [
              ...current.worktrees,
              {
                worktreeId: command.worktreeId as string,
                projectId: PROJECT,
                path: command.path as string,
                branch: command.branch as string,
                status: "ready",
              },
            ],
          } as RuntimeProjection);
        if (command.type === "thread.start")
          update({
            ...current,
            threads: [
              ...current.threads,
              {
                ...thread(command.threadId as string, command.worktreeId as string, "idle", "2026-01-02T00:00:00.000Z"),
              },
            ],
          } as RuntimeProjection);
      },
    });
    const result = (await dispatch("agentstart", {
      cwd: "/work/app-worktrees/ui",
      provider: "codex",
      prompt: "Write the API docs",
      branch: "docs/api",
    })) as { started: boolean; worktree: { branch: string; path: string } };
    expect(result.started).toBe(true);
    expect(result.worktree).toEqual({ branch: "docs/api", path: "/work/app-worktrees/docs-api-000003" });
    expect(sent.map((command) => command.type)).toEqual(["worktree.create", "thread.start", "thread.send"]);
    expect(sent[0]).toMatchObject({ baseRef: "ui", workspaceRoot: "/work/app-worktrees", branch: "docs/api" });
    expect(sent[1]).toMatchObject({
      provider: "codex",
      cwd: "/work/app-worktrees/docs-api-000003",
      permissionMode: "full-access",
    });
    expect(sent[2]).toMatchObject({ type: "thread.send", text: "Write the API docs" });
  });

  it("checks out a branch that exists instead of making it again from the caller's branch", async () => {
    const { dispatch, sent, update } = harness({
      results: { "review.git.branches": { current: "ui", local: ["ui", "main", "release"], remote: ["hotfix"] } },
      onCommand: (command, current) => {
        if (command.type === "worktree.create")
          update({
            ...current,
            worktrees: [
              ...current.worktrees,
              {
                worktreeId: command.worktreeId as string,
                projectId: PROJECT,
                path: command.path as string,
                branch: command.branch as string,
                status: "ready",
              },
            ],
          } as RuntimeProjection);
        if (command.type === "thread.start")
          update({
            ...current,
            threads: [
              ...current.threads,
              thread(command.threadId as string, command.worktreeId as string, "idle", "2026-01-02T00:00:00.000Z"),
            ],
          } as RuntimeProjection);
      },
    });
    await dispatch("agentstart", { cwd: "/work/app-worktrees/ui", provider: "codex", prompt: "x", branch: "release" });
    expect(sent[0]).toMatchObject({ type: "worktree.create", branch: "release", checkoutExistingBranch: true });
    expect(sent[0]).not.toHaveProperty("baseRef");
    await dispatch("agentstart", { cwd: "/work/app-worktrees/ui", provider: "codex", prompt: "x", branch: "hotfix" });
    expect(sent.filter((command) => command.type === "worktree.create").at(-1)).toMatchObject({
      branch: "hotfix",
      checkoutExistingBranch: true,
    });
  });

  it("refuses a branch that is already checked out, naming the folder, and makes no worktree", async () => {
    const { dispatch, sent } = harness({
      results: {
        "review.git.branches": {
          current: "ui",
          local: ["ui", "main"],
          remote: [],
          details: { main: { worktreePath: "/work/app" } },
        },
      },
    });
    await expect(
      dispatch("agentstart", { cwd: "/work/app-worktrees/ui", provider: "codex", prompt: "x", branch: "main" }),
    ).rejects.toThrow("main is already checked out in /work/app");
    await expect(
      dispatch("agentstart", { cwd: "/work/app-worktrees/ui", provider: "codex", prompt: "x", branch: "ui" }),
    ).rejects.toThrow("You are already on ui");
    expect(sent.some((command) => command.type === "worktree.create")).toBe(false);
  });

  it("never starts an agent with more access than the agents in the caller's worktree", async () => {
    const start = async (me: { status: string; permissionMode?: string }) => {
      const { dispatch, sent, update, state } = harness({
        onCommand: (command, current) => {
          if (command.type === "worktree.create") update(readyWorktree(command, current));
          if (command.type !== "thread.start") return;
          update({
            ...current,
            threads: [
              ...current.threads,
              thread(command.threadId as string, command.worktreeId as string, "idle", "2026-01-02T00:00:00.000Z"),
            ],
          } as RuntimeProjection);
        },
      });
      update({
        ...state(),
        threads: state().threads.map((entry) => (entry.threadId === ME ? { ...entry, ...me } : entry)),
      } as RuntimeProjection);
      await dispatch("agentstart", { cwd: "/work/app", provider: "codex", prompt: "Review it" });
      return sent.find((command) => command.type === "thread.start")?.permissionMode;
    };
    expect(await start({ status: "idle", permissionMode: "read-only" })).toBe("read-only");
    expect(await start({ status: "idle", permissionMode: "supervised" })).toBe("supervised");
    expect(await start({ status: "idle" })).toBe("full-access");
    expect(await start({ status: "stopped", permissionMode: "full-access" })).toBe("supervised");
  });

  it("explains why an agent cannot start", async () => {
    const { dispatch, sent } = harness();
    await expect(dispatch("agentstart", { cwd: "/work/app", provider: "gemini", prompt: "x" })).rejects.toThrow(
      "Gemini is not installed here. Install the Gemini CLI.",
    );
    expect(sent).toEqual([]);
  });

  it("follows the access chosen in Settings", async () => {
    const off = harness({ access: "off" });
    expect(await off.dispatch("agentaccess", {})).toEqual({ access: "off", scope: "project" });
    await expect(off.dispatch("agentlist", { cwd: "/work/app" })).rejects.toMatchObject({ status: 403 });

    const read = harness({ access: "read" });
    await expect(read.dispatch("agentlist", { cwd: "/work/app" })).resolves.toBeDefined();
    const blocked = read.dispatch("agentsend", { cwd: "/work/app", agent: PEER, text: "hi" });
    await expect(blocked).rejects.toBeInstanceOf(BrowserControlError);
    await expect(blocked).rejects.toThrow("not start or message them");
    await expect(read.dispatch("agentconnect", { cwd: "/work/app", service: "github" })).resolves.toMatchObject({
      status: "asked",
    });
    await expect(off.dispatch("agentconnect", { cwd: "/work/app", service: "github" })).rejects.toMatchObject({
      status: 403,
    });
  });

  it("finds and uses connected services' tools for the caller's worktree, even with agent tools off", async () => {
    const { dispatch, sent } = harness({
      access: "off",
      results: {
        "mcp.tools.find": { services: [{ name: "vercel", status: "ready", toolCount: 1 }], tools: [] },
        "mcp.tools.call": { content: [{ type: "text", text: "ok" }] },
      },
    });
    await expect(dispatch("toolfind", { cwd: "/work/app-worktrees/ui", query: "deploy" })).resolves.toMatchObject({
      services: [{ name: "vercel" }],
    });
    await expect(
      dispatch("tooluse", { cwd: "/work/app-worktrees/ui", service: "vercel", tool: "deploy", arguments: { a: 1 } }),
    ).resolves.toEqual({ content: [{ type: "text", text: "ok" }] });
    expect(sent).toEqual([
      { type: "mcp.tools.find", query: "deploy", worktreeId: FEATURE },
      { type: "mcp.tools.call", server: "vercel", tool: "deploy", arguments: { a: 1 }, worktreeId: FEATURE },
    ]);
  });

  it("asks the person to connect a catalog service and says what to do next", async () => {
    const { dispatch, asked } = harness();
    await expect(
      dispatch("agentconnect", { cwd: "/work/app", service: "GitHub", reason: "I need to open a pull request." }),
    ).resolves.toEqual({
      status: "asked",
      connector: "github",
      message: "Asked the person to connect GitHub in ZLI. Once they connect, start a new session to use it.",
    });
    expect(asked).toEqual([
      { title: "app", body: "Codex asks to connect GitHub. I need to open a pull request.", connectorId: "github" },
    ]);
  });

  it("asks for a sign-in when the server is added but signed out, and does nothing when it is ready", async () => {
    const signedOut = harness({ servers: [linear], signIns: [{ name: "linear", url: linear.url, signedIn: false }] });
    await expect(signedOut.dispatch("agentconnect", { cwd: "/work/app", service: "linear" })).resolves.toMatchObject({
      status: "asked",
      message: "Asked the person to sign in to Linear in ZLI. Once they sign in, try again.",
    });
    expect(signedOut.asked).toEqual([
      { title: "app", body: "Codex asks you to sign in to Linear.", connectorId: "linear" },
    ]);

    const ready = harness({ servers: [linear], signIns: [{ name: "linear", url: linear.url, signedIn: true }] });
    await expect(ready.dispatch("agentconnect", { cwd: "/work/app", service: "Linear" })).resolves.toMatchObject({
      status: "connected",
    });
    expect(ready.asked).toEqual([]);
  });

  it("finds servers the person added by name and rejects unknown services", async () => {
    const custom = { name: "my-db", enabled: false, command: "db-mcp", args: [], env: {} };
    const { dispatch, asked } = harness({ servers: [custom] });
    await expect(dispatch("agentconnect", { cwd: "/elsewhere", service: "My-DB" })).resolves.toMatchObject({
      status: "asked",
      connector: "my-db",
    });
    expect(asked).toEqual([{ title: "ZLI", body: "An agent asks to connect my-db.", connectorId: "my-db" }]);
    await expect(dispatch("agentconnect", { cwd: "/work/app", service: "nope" })).rejects.toThrow(
      "ZLI has no connector called nope.",
    );
  });
});

describe("agent names", () => {
  const named = (names: Record<string, string>) => {
    const h = harness();
    h.update({
      ...h.state(),
      threads: h
        .state()
        .threads.map((entry) => (names[entry.threadId] ? { ...entry, name: names[entry.threadId] } : entry)),
      terminals: h
        .state()
        .terminals.map((entry) => (names[entry.terminalId] ? { ...entry, name: names[entry.terminalId] } : entry)),
    } as RuntimeProjection);
    return h;
  };

  it("lists names and finds an agent by name without regard to case", async () => {
    const { dispatch, sent } = named({ [PEER]: "Bob", [TERMINAL]: "John" });
    const listed = (await dispatch("agentlist", { cwd: "/work/app" })) as {
      agents: Array<{ id: string; name?: string; project: string }>;
    };
    expect(listed.agents.map((agent) => [agent.id, agent.name, agent.project])).toEqual([
      [ME, undefined, "app"],
      [PEER, "Bob", "app"],
      [TERMINAL, "John", "app"],
    ]);
    await expect(dispatch("agentread", { cwd: "/work/app", agent: "bob" })).resolves.toMatchObject({
      agent: { id: PEER, name: "Bob" },
    });
    await dispatch("agentsend", { cwd: "/work/app", agent: "JOHN", text: "hi" });
    expect(sent.at(-2)).toMatchObject({ type: "terminal.write", terminalId: TERMINAL });
  });

  it("signs a message with the sender's name", async () => {
    const { dispatch, sent } = named({ [ME]: "Ana", [PEER]: "Bob" });
    await dispatch("agentsend", { cwd: "/work/app", agent: "Bob", text: "Please rebase." });
    expect(sent[0]).toMatchObject({
      type: "thread.queue",
      threadId: PEER,
      text: "Message to Bob from Ana, another agent in ZLI, working on branch main (reply to Ana):\n\nPlease rebase.",
    });
  });

  it("prefers an exact id over a name, and asks for the id when a name is shared", async () => {
    const { dispatch } = named({ [PEER]: TERMINAL, [TERMINAL]: "Bob", [ME]: "bob" });
    await expect(dispatch("agentread", { cwd: "/work/app", agent: TERMINAL })).resolves.toMatchObject({
      agent: { id: TERMINAL },
    });
    await expect(dispatch("agentread", { cwd: "/work/app", agent: "Bob" })).rejects.toThrow(
      `More than one agent is called Bob. Use the id instead: ${ME}, ${TERMINAL}.`,
    );
  });

  it("names a new agent, and refuses a taken name before making a worktree", async () => {
    const { dispatch, sent } = named({ [PEER]: "Bob" });
    await expect(
      dispatch("agentstart", { cwd: "/work/app", provider: "codex", prompt: "x", name: "BOB" }),
    ).rejects.toMatchObject({ status: 409 });
    expect(sent).toEqual([]);

    const started = harness({
      onCommand: (command, current) => {
        if (command.type === "worktree.create") started.update(readyWorktree(command, current));
        if (command.type === "thread.start")
          started.update({
            ...current,
            threads: [
              ...current.threads,
              {
                ...thread(command.threadId as string, command.worktreeId as string, "idle", "2026-01-02T00:00:00.000Z"),
                name: command.name as string,
              },
            ],
          } as RuntimeProjection);
      },
    });
    const result = (await started.dispatch("agentstart", {
      cwd: "/work/app",
      provider: "codex",
      prompt: "Review the auth endpoint",
      name: "John",
    })) as { agent: { name?: string } };
    expect(started.sent[0]).toMatchObject({ type: "worktree.create", snapshotOf: MAIN });
    expect(started.sent[1]).toMatchObject({ type: "thread.start", name: "John" });
    expect(result.agent.name).toBe("John");
  });
});

describe("agents in other projects", () => {
  it("keeps agents to their own project unless Settings allow every project", async () => {
    const { dispatch, sent } = harness();
    await expect(dispatch("agentlist", { cwd: "/work/app", allProjects: true })).rejects.toMatchObject({
      status: 403,
    });
    await expect(dispatch("agentread", { cwd: "/work/app", agent: `other/${FOREIGN}` })).rejects.toThrow(
      "ZLI Settings keep agents to their own project.",
    );
    await expect(
      dispatch("agentsend", { cwd: "/work/app", agent: FOREIGN, project: "other", text: "hi" }),
    ).rejects.toMatchObject({
      status: 403,
    });
    // Without a project, an agent in another project is found, and still needs Settings to allow it.
    await expect(dispatch("agentread", { cwd: "/work/app", agent: FOREIGN })).rejects.toMatchObject({ status: 403 });
    expect(sent).toEqual([]);
  });

  it("lists every project's agents with the caller's project first", async () => {
    const { dispatch } = harness({ scope: "all" });
    const listed = (await dispatch("agentlist", { cwd: "/work/other", allProjects: true })) as {
      project: string;
      agents: Array<{ id: string; project: string; projectId: string }>;
    };
    expect(listed.project).toBe("other");
    expect(listed.agents.map((agent) => [agent.id, agent.project])).toEqual([
      [FOREIGN, "other"],
      [ME, "app"],
      [PEER, "app"],
      [TERMINAL, "app"],
    ]);
    expect(listed.agents[1]?.projectId).toBe(PROJECT);
  });

  it("reads and messages an agent in another project by project/agent or the project field", async () => {
    const { dispatch, sent, update, state } = harness({ scope: "all" });
    update({
      ...state(),
      threads: state().threads.map((entry) => (entry.threadId === FOREIGN ? { ...entry, name: "Api" } : entry)),
    } as RuntimeProjection);
    await expect(dispatch("agentread", { cwd: "/work/app", agent: "OTHER/api" })).resolves.toMatchObject({
      agent: { id: FOREIGN, project: "other" },
    });
    await dispatch("agentsend", {
      cwd: "/work/app",
      agent: "api",
      project: OTHER_PROJECT,
      text: "What does /login return?",
    });
    expect(sent[0]).toEqual({
      type: "thread.queue",
      queueId: expect.any(String),
      threadId: FOREIGN,
      text: `Message to Api from an agent in the ZLI project app, working on branch main (reply to app/${ME}):\n\nWhat does /login return?`,
      fromThreadId: ME,
    });
  });

  const withNames = (h: ReturnType<typeof harness>, names: Record<string, string>) =>
    h.update({
      ...h.state(),
      threads: h
        .state()
        .threads.map((entry) => (names[entry.threadId] ? { ...entry, name: names[entry.threadId] } : entry)),
    } as RuntimeProjection);

  it("finds an agent in another project by its name alone", async () => {
    const h = harness({ scope: "all" });
    withNames(h, { [ME]: "Bob", [FOREIGN]: "Kim" });
    await h.dispatch("agentsend", { cwd: "/work/app", agent: "KIM", text: "hi" });
    expect(h.sent[0]).toEqual({
      type: "thread.queue",
      queueId: expect.any(String),
      threadId: FOREIGN,
      text: "Message to Kim from Bob, an agent in the ZLI project app, working on branch main (reply to app/Bob):\n\nhi",
      fromThreadId: ME,
    });
  });

  it("asks the person before reaching another project, and goes on once they allow it", async () => {
    const asks: ReachAsk[] = [];
    const settings = { scope: "project" };
    const h = harness({
      get scope() {
        return settings.scope;
      },
      reach: async (request) => {
        asks.push(request);
        settings.scope = "all";
        return "allowed";
      },
    });
    withNames(h, { [ME]: "Bob", [FOREIGN]: "Kim" });
    await expect(h.dispatch("agentsend", { cwd: "/work/app", agent: "Kim", text: "hi" })).resolves.toMatchObject({
      delivered: true,
      agent: { id: FOREIGN, project: "other" },
    });
    expect(asks).toEqual([{ agent: "Bob", project: "app", target: { agent: "Kim", project: "other" } }]);
    await h.dispatch("agentread", { cwd: "/work/app", agent: "other/kim" });
    expect(asks).toHaveLength(1);
  });

  it("says what happened when the person declines or does not answer", async () => {
    let outcome: "declined" | "unanswered" = "declined";
    const h = harness({ reach: async () => outcome });
    withNames(h, { [FOREIGN]: "Kim" });
    await expect(h.dispatch("agentsend", { cwd: "/work/app", agent: "kim", text: "hi" })).rejects.toMatchObject({
      status: 403,
      message:
        "Kim works in another ZLI project, and the person chose to keep agents to their own project. Tell them what you needed. They can change this in ZLI Settings, under Agents.",
    });
    outcome = "unanswered";
    await expect(h.dispatch("agentread", { cwd: "/work/app", agent: "kim" })).rejects.toThrow(
      "they have not answered yet",
    );
    expect(h.sent).toEqual([]);
  });

  it("goes on when the person changed Settings instead of answering", async () => {
    const settings = { scope: "project" };
    const h = harness({
      get scope() {
        return settings.scope;
      },
      reach: async () => {
        settings.scope = "all";
        return "unanswered";
      },
    });
    withNames(h, { [FOREIGN]: "Kim" });
    await expect(h.dispatch("agentread", { cwd: "/work/app", agent: "kim" })).resolves.toMatchObject({
      agent: { id: FOREIGN },
    });
  });

  it("does not ask about an agent that does not exist, and names every match of a shared name", async () => {
    const asks: ReachAsk[] = [];
    const h = harness({
      reach: async (request) => {
        asks.push(request);
        return "allowed";
      },
    });
    await expect(h.dispatch("agentread", { cwd: "/work/app", agent: "other/nobody" })).rejects.toThrow(
      "ZLI Settings keep agents to their own project.",
    );
    await expect(h.dispatch("agentread", { cwd: "/work/app", agent: "nobody" })).rejects.toMatchObject({
      status: 404,
      message: "No ZLI project has a running agent called nobody. Call list_agents for the names and ids.",
    });
    expect(asks).toEqual([]);

    const third = "00000000-0000-4000-8000-0000000000a3";
    const thirdWorktree = "00000000-0000-4000-8000-0000000000b4";
    const twin = "00000000-0000-4000-8000-0000000000c5";
    h.update({
      ...h.state(),
      projects: [...h.state().projects, { projectId: third, path: "/work/third", name: "third" }],
      worktrees: [
        ...h.state().worktrees,
        { worktreeId: thirdWorktree, projectId: third, path: "/work/third", branch: "main", status: "ready" },
      ],
      threads: [
        ...h.state().threads.map((entry) => (entry.threadId === FOREIGN ? { ...entry, name: "Kim" } : entry)),
        { ...thread(twin, thirdWorktree, "idle", "2026-01-01T00:00:05.000Z"), name: "kim" },
      ],
    } as RuntimeProjection);
    await expect(h.dispatch("agentread", { cwd: "/work/app", agent: "Kim" })).rejects.toThrow(
      "More than one agent in other projects is called Kim: other/Kim, third/kim. Write the one you mean as project/agent.",
    );
    expect(asks).toEqual([{ agent: "Codex", project: "app" }]);
  });

  it("tells the caller who it is and that other projects exist", async () => {
    const h = harness();
    withNames(h, { [ME]: "Bob" });
    const listed = (await h.dispatch("agentlist", { cwd: "/work/app" })) as {
      you?: { id: string; name?: string };
      agents: Array<{ id: string; you?: true }>;
      otherProjects?: string;
    };
    expect(listed.you).toEqual({ name: "Bob", id: ME });
    expect(listed.agents.filter((agent) => agent.you).map((agent) => agent.id)).toEqual([ME]);
    expect(listed.otherProjects).toContain("ZLI asks the person");
  });

  it("asks before listing every project", async () => {
    const asks: ReachAsk[] = [];
    const h = harness({
      reach: async (request) => {
        asks.push(request);
        return "allowed";
      },
    });
    const listed = (await h.dispatch("agentlist", { cwd: "/work/app", allProjects: true })) as {
      agents: Array<{ id: string }>;
    };
    expect(asks).toEqual([{ agent: "Codex", project: "app" }]);
    expect(listed.agents.map((agent) => agent.id)).toContain(FOREIGN);
  });

  it("explains a bad project reference", async () => {
    const { dispatch } = harness({ scope: "all" });
    await expect(dispatch("agentread", { cwd: "/work/app", agent: "nope/bob" })).rejects.toMatchObject({
      status: 404,
      message: "ZLI has no project called nope. Call list_agents with allProjects for the project names.",
    });
    await expect(dispatch("agentread", { cwd: "/work/app", agent: "a/b/c" })).rejects.toThrow(
      "Write an agent in another project as project/agent, such as api/bob.",
    );
    await expect(dispatch("agentread", { cwd: "/work/app", agent: "other/x", project: "app" })).rejects.toThrow(
      "other/x points at project other, but project is app. Give the project in one place.",
    );
  });

  describe("every way a reach can go", () => {
    const ANA = "00000000-0000-4000-8000-0000000000c6";
    const TESS = "00000000-0000-4000-8000-0000000000d2";
    type Outcome = "allowed" | "declined" | "unanswered";

    /** A harness whose Settings keep agents to their own project until the person allows it. */
    const asking = (answer: (h: ReturnType<typeof harness>) => Outcome, access = "full") => {
      const settings = { scope: "project", access };
      const asks: ReachAsk[] = [];
      const h: ReturnType<typeof harness> = harness({
        get scope() {
          return settings.scope;
        },
        get access() {
          return settings.access;
        },
        reach: async (request) => {
          asks.push(request);
          const outcome = answer(h);
          if (outcome === "allowed") settings.scope = "all";
          return outcome;
        },
      });
      return { ...h, asks };
    };
    const patch = (h: ReturnType<typeof harness>, threadId: string, changes: Record<string, unknown>) =>
      h.update({
        ...h.state(),
        threads: h.state().threads.map((entry) => (entry.threadId === threadId ? { ...entry, ...changes } : entry)),
      } as RuntimeProjection);

    it("prefers a name in the caller's project and never asks about it", async () => {
      const h = asking(() => "allowed");
      withNames(h, { [PEER]: "Kim", [FOREIGN]: "Kim" });
      await expect(h.dispatch("agentread", { cwd: "/work/app", agent: "kim" })).resolves.toMatchObject({
        agent: { id: PEER },
      });
      await expect(h.dispatch("agentread", { cwd: "/work/app", agent: "app/KIM" })).resolves.toMatchObject({
        agent: { id: PEER },
      });
      expect(h.asks).toEqual([]);
      await expect(h.dispatch("agentread", { cwd: "/work/app", agent: "other/kim" })).resolves.toMatchObject({
        agent: { id: FOREIGN },
      });
      expect(h.asks).toHaveLength(1);
    });

    it("matches a name in another project without regard to case or extra spaces", async () => {
      const h = asking(() => "allowed");
      withNames(h, { [FOREIGN]: "Kim Lee" });
      await expect(h.dispatch("agentread", { cwd: "/work/app", agent: "  KIM   lee " })).resolves.toMatchObject({
        agent: { id: FOREIGN },
      });
      expect(h.asks).toEqual([{ agent: "Codex", project: "app", target: { agent: "Kim Lee", project: "other" } }]);
    });

    it("signs the question and the message with as when agents share a worktree", async () => {
      const h = asking(() => "allowed");
      h.update({
        ...h.state(),
        threads: [...h.state().threads, { ...thread(ANA, MAIN, "idle", "2026-01-01T00:00:06.000Z"), name: "Ana" }],
      } as RuntimeProjection);
      withNames(h, { [ME]: "Bob", [FOREIGN]: "Kim" });
      await expect(
        h.dispatch("agentsend", { cwd: "/work/app", agent: "Kim", text: "hi", as: "nobody" }),
      ).rejects.toThrow("No agent in your worktree is called nobody.");
      expect(h.asks).toEqual([]);
      await h.dispatch("agentsend", { cwd: "/work/app", agent: "Kim", text: "hi", as: "ana" });
      expect(h.asks).toEqual([{ agent: "Ana", project: "app", target: { agent: "Kim", project: "other" } }]);
      expect(h.sent[0]?.text).toBe(
        "Message to Kim from Ana, an agent in the ZLI project app, working on branch main (reply to app/Ana):\n\nhi",
      );
    });

    it("asks for an agent it cannot name and sends the message unsigned", async () => {
      const h = asking(() => "allowed");
      h.update({
        ...h.state(),
        threads: [...h.state().threads, { ...thread(ANA, MAIN, "idle", "2026-01-01T00:00:06.000Z"), name: "Ana" }],
      } as RuntimeProjection);
      withNames(h, { [FOREIGN]: "Kim" });
      await expect(h.dispatch("agentsend", { cwd: "/work/app", agent: "Kim", text: "hi" })).resolves.toMatchObject({
        note: expect.stringContaining("Pass as with your own name or id"),
      });
      expect(h.asks[0]?.agent).toBe("An agent");
      expect(h.sent[0]?.text).toBe(
        "Message to Kim from an agent in the ZLI project app, working on branch main:\n\nhi",
      );
    });

    it("stops when the agent stopped while the person answered", async () => {
      const h = asking((current) => {
        patch(current, FOREIGN, { status: "stopped" });
        return "allowed";
      });
      withNames(h, { [FOREIGN]: "Kim" });
      await expect(h.dispatch("agentsend", { cwd: "/work/app", agent: "Kim", text: "hi" })).rejects.toMatchObject({
        status: 409,
        message: "Kim stopped while ZLI waited for the person's answer. Call list_agents to see who is running.",
      });
      expect(h.sent).toEqual([]);
    });

    it("uses what the agent is doing and called once the person answered", async () => {
      const h = asking((current) => {
        patch(current, FOREIGN, { status: "working", name: "Kimberly" });
        return "allowed";
      });
      withNames(h, { [FOREIGN]: "Kim" });
      await expect(h.dispatch("agentsend", { cwd: "/work/app", agent: "Kim", text: "hi" })).resolves.toMatchObject({
        delivered: false,
        queued: true,
        agent: { name: "Kimberly", status: "working" },
      });
      expect(h.sent[0]?.text).toMatch(/^Message to Kimberly from /u);
    });

    it("reads what the agent wrote while the person answered", async () => {
      const h = asking((current) => {
        current.update({
          ...current.state(),
          messages: [{ messageId: "m3", threadId: FOREIGN, role: "assistant", text: "Login returns a token." }],
        } as RuntimeProjection);
        return "allowed";
      });
      withNames(h, { [FOREIGN]: "Kim" });
      await expect(h.dispatch("agentread", { cwd: "/work/app", agent: "Kim" })).resolves.toMatchObject({
        messages: [{ role: "assistant", text: "Login returns a token." }],
      });
    });

    it("does not ask about a failed agent for a message, and still lets the person allow reading it", async () => {
      const h = asking(() => "allowed");
      withNames(h, { [FOREIGN]: "Kim" });
      patch(h, FOREIGN, { status: "failed" });
      await expect(h.dispatch("agentsend", { cwd: "/work/app", agent: "Kim", text: "hi" })).rejects.toMatchObject({
        status: 409,
        message: "That agent failed and cannot take messages.",
      });
      await expect(h.dispatch("agentsend", { cwd: "/work/app", agent: "other/Kim", text: "hi" })).rejects.toThrow(
        "That agent failed",
      );
      expect(h.asks).toEqual([]);
      await expect(h.dispatch("agentread", { cwd: "/work/app", agent: "Kim" })).resolves.toMatchObject({
        agent: { id: FOREIGN, status: "failed" },
      });
      expect(h.asks).toHaveLength(1);
    });

    it("reads and messages a terminal agent in another project, once it finished starting", async () => {
      const h = asking((current) => {
        current.update({
          ...current.state(),
          terminals: current
            .state()
            .terminals.map((entry) => (entry.terminalId === TESS ? { ...entry, status: "running" } : entry)),
        } as RuntimeProjection);
        return "allowed";
      });
      h.update({
        ...h.state(),
        terminals: [
          ...h.state().terminals,
          {
            terminalId: TESS,
            worktreeId: ELSEWHERE,
            title: "Claude Code",
            status: "starting",
            lastSequence: 0,
            kind: "agent",
            agent: { provider: "claude-code" },
            name: "Tess",
            createdAt: "2026-01-01T00:00:07.000Z",
          },
        ],
      } as RuntimeProjection);
      await expect(h.dispatch("agentsend", { cwd: "/work/app", agent: "tess", text: "hi" })).resolves.toMatchObject({
        delivered: true,
        agent: { id: TESS, kind: "terminal", project: "other" },
      });
      expect(
        h.sent.filter((command) => command.type === "terminal.write").map((command) => command.terminalId),
      ).toEqual([TESS, TESS]);
      await expect(h.dispatch("agentread", { cwd: "/work/app", agent: "Tess" })).resolves.toMatchObject({
        output: "> fixing tests",
      });
    });

    it("never asks while agent tools are off, or for a message while agents may only read", async () => {
      const off = asking(() => "allowed", "off");
      withNames(off, { [FOREIGN]: "Kim" });
      await expect(off.dispatch("agentread", { cwd: "/work/app", agent: "Kim" })).rejects.toThrow(
        "Agent tools are turned off in ZLI Settings, under Agents.",
      );
      expect(off.asks).toEqual([]);

      const reading = asking(() => "allowed", "read");
      withNames(reading, { [FOREIGN]: "Kim" });
      await expect(reading.dispatch("agentsend", { cwd: "/work/app", agent: "Kim", text: "hi" })).rejects.toThrow(
        "not start or message them",
      );
      expect(reading.asks).toEqual([]);
      await expect(reading.dispatch("agentread", { cwd: "/work/app", agent: "Kim" })).resolves.toMatchObject({
        agent: { id: FOREIGN },
      });
      expect(reading.asks).toHaveLength(1);
    });

    it("says no for a shared name or the list of every project when the person declines", async () => {
      const h = asking(() => "declined");
      const third = "00000000-0000-4000-8000-0000000000a3";
      const thirdWorktree = "00000000-0000-4000-8000-0000000000b4";
      const twin = "00000000-0000-4000-8000-0000000000c5";
      h.update({
        ...h.state(),
        projects: [...h.state().projects, { projectId: third, path: "/work/third", name: "third" }],
        worktrees: [
          ...h.state().worktrees,
          { worktreeId: thirdWorktree, projectId: third, path: "/work/third", branch: "main", status: "ready" },
        ],
        threads: [
          ...h.state().threads,
          { ...thread(twin, thirdWorktree, "idle", "2026-01-01T00:00:05.000Z"), name: "Kim" },
        ],
      } as RuntimeProjection);
      withNames(h, { [FOREIGN]: "Kim" });
      const declined =
        "That needs another ZLI project, and the person chose to keep agents to their own project. Tell them what you needed. They can change this in ZLI Settings, under Agents.";
      await expect(h.dispatch("agentread", { cwd: "/work/app", agent: "Kim" })).rejects.toThrow(declined);
      await expect(h.dispatch("agentlist", { cwd: "/work/app", allProjects: true })).rejects.toMatchObject({
        status: 403,
        message: declined,
      });
    });

    it("lets the other agent reply by name once every project is allowed", async () => {
      const h = harness({ scope: "all" });
      withNames(h, { [ME]: "Bob", [FOREIGN]: "Kim" });
      await h.dispatch("agentsend", { cwd: "/work/other", agent: "Bob", text: "On it." });
      await h.dispatch("agentsend", { cwd: "/work/other", agent: "app/bob", text: "Done." });
      expect(h.sent.map((command) => [command.threadId, command.text])).toEqual([
        [
          ME,
          "Message to Bob from Kim, an agent in the ZLI project other, working on branch main (reply to other/Kim):\n\nOn it.",
        ],
        [
          ME,
          "Message to Bob from Kim, an agent in the ZLI project other, working on branch main (reply to other/Kim):\n\nDone.",
        ],
      ]);
    });

    it("names the project when an agent there is missing and every project is allowed", async () => {
      const h = harness({ scope: "all" });
      await expect(h.dispatch("agentread", { cwd: "/work/app", agent: "other/nobody" })).rejects.toMatchObject({
        status: 404,
        message: "Project other has no running agent nobody. Call list_agents for the names and ids.",
      });
      await expect(h.dispatch("agentread", { cwd: "/work/app", agent: "nobody" })).rejects.toMatchObject({
        status: 404,
        message: "No ZLI project has a running agent called nobody. Call list_agents for the names and ids.",
      });
    });

    it("lists every project without asking again once the person allowed it", async () => {
      const h = asking(() => "allowed");
      await h.dispatch("agentlist", { cwd: "/work/app", allProjects: true });
      await h.dispatch("agentlist", { cwd: "/work/app", allProjects: true });
      expect(h.asks).toHaveLength(1);
    });
  });
});

describe("sub-agents", () => {
  it("routes a report by the previous parent id and leaves a limited parent paused", async () => {
    const h = harness();
    h.update({
      ...h.state(),
      threads: h
        .state()
        .threads.map((t) =>
          t.threadId === ME
            ? { ...t, startedBy: STOPPED }
            : t.threadId === PEER
              ? { ...t, continues: STOPPED, sessionId: "same", status: "failed", usageLimit: {} }
              : t.threadId === STOPPED
                ? { ...t, sessionId: "same" }
                : t,
        ),
    } as RuntimeProjection);
    await expect(
      h.dispatch("agentsend", { cwd: "/work/app", agent: STOPPED, text: "Review finished" }),
    ).resolves.toMatchObject({ delivered: false, saved: true });
    expect(h.sent.at(-1)).toMatchObject({ type: "thread.queue", threadId: PEER, fromThreadId: ME });
  });
  const starting = () => {
    const h = harness({
      onCommand: (command, current) => {
        if (command.type === "worktree.create")
          h.update({
            ...current,
            worktrees: [
              ...current.worktrees,
              {
                worktreeId: command.worktreeId as string,
                projectId: PROJECT,
                path: command.path as string,
                branch: command.branch as string,
                status: "ready",
              },
            ],
          } as RuntimeProjection);
        if (command.type === "thread.start")
          h.update({
            ...current,
            threads: [
              ...current.threads,
              {
                ...thread(command.threadId as string, command.worktreeId as string, "idle", "2026-01-02T00:00:00.000Z"),
                ...(command.name ? { name: command.name as string } : {}),
                ...(command.startedBy ? { startedBy: command.startedBy as string } : {}),
              },
            ],
          } as RuntimeProjection);
      },
    });
    return h;
  };

  const proof = (worktree: string, id: string) =>
    createHmac("sha256", "test-key")
      .update(JSON.stringify([worktree, id]))
      .digest("base64url");

  it("routes Neon 4 through the HTTP tool host with its verified parent's permissions", async () => {
    const h = starting();
    h.update({
      ...h.state(),
      threads: h.state().threads.map((t) => (t.threadId === PEER ? { ...t, permissionMode: "supervised" } : t)),
      terminals: h
        .state()
        .terminals.map((t) => ({ ...t, agent: { provider: "claude-code", permissionMode: "read-only" } })),
      providers: [
        {
          provider: "droid",
          displayName: "Droid",
          status: "found",
          path: "/bin/droid",
          models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon" }],
        },
      ],
    });
    const dir = await mkdtemp(join(tmpdir(), "zli-worker-"));
    const controlFile = join(dir, "control.json");
    const control = new BrowserControlServer({ endpointPath: controlFile, dispatch: h.dispatch });
    try {
      await control.start();
      const host = await startToolHost({ controlFile });
      try {
        const key = encodeCaller({ worktreeId: FEATURE, cwd: "/work/app-worktrees/ui" });
        const response = await fetch(`http://127.0.0.1:${host.port}/mcp/zli/${key}`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${host.token}`,
            "X-Zli-Caller": proof(FEATURE, PEER),
            "content-type": "application/json",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "start_agent", arguments: { model: "Neon 4", prompt: "Check the checkout" } },
          }),
        });
        const reply = await response.json();
        expect(reply.result?.isError, JSON.stringify(reply)).not.toBe(true);
        expect(h.sent.find((c) => c.type === "thread.start")).toMatchObject({
          provider: "droid",
          model: "gemini-4-neon",
          startedBy: PEER,
          permissionMode: "supervised",
        });
      } finally {
        await host.close();
      }
    } finally {
      control.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("lets a full-access buddy work with another through the HTTP tool host, and nobody without proof", async () => {
    const buddy = { role: "buddy", permissionMode: "full-access", maxActiveJobs: 2, handoffs: [], memory: [] };
    const h = harness();
    h.update({
      ...h.state(),
      buddies: [
        { ...buddy, buddyId: "pip", name: "Pip", chatThreadId: PEER },
        { ...buddy, buddyId: "rex", name: "Rex", title: "Tester" },
      ],
    } as unknown as RuntimeProjection);
    const dir = await mkdtemp(join(tmpdir(), "zli-buddy-"));
    const controlFile = join(dir, "control.json");
    const control = new BrowserControlServer({ endpointPath: controlFile, dispatch: h.dispatch });
    await control.start();
    const host = await startToolHost({ controlFile });
    const call = async (name: string, args: object, caller?: string) => {
      const key = encodeCaller({ worktreeId: FEATURE, cwd: "/work/app-worktrees/ui" });
      const response = await fetch(`http://127.0.0.1:${host.port}/mcp/zli/${key}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${host.token}`,
          "content-type": "application/json",
          ...(caller ? { "X-Zli-Caller": caller } : {}),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      return JSON.stringify(await response.json());
    };
    try {
      const work = { buddy: "Rex", goal: "Check the checkout" };
      const routine = { buddy: "Rex", goal: "Check the checkout", schedule: "0 9 * * *" };
      expect(await call("assign_task", work)).toContain("may do more than you may");
      expect(h.sent).toEqual([]);
      const given = await call("assign_task", work, proof(FEATURE, PEER));
      expect(
        h.sent.find((command) => command.type === "task.assign"),
        given,
      ).toMatchObject({
        task: { buddyId: "rex", goal: "Check the checkout" },
      });
      const set = await call("set_routine", routine, proof(FEATURE, PEER));
      expect(
        h.sent.find((command) => command.type === "routine.create"),
        set,
      ).toMatchObject({
        routine: { buddyId: "rex" },
      });
      expect(set).toContain("can pause or remove it");
    } finally {
      await host.close();
      control.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each(["full-access", "supervised", "read-only"] as const)(
    "uses the verified parent's %s mode even alongside another agent",
    async (permissionMode) => {
      const h = starting();
      h.update({
        ...h.state(),
        threads: h
          .state()
          .threads.map((t) =>
            t.threadId === PEER ? { ...t, permissionMode, accountId: "acct-parent", model: "lead" } : t,
          ),
        terminals: h.state().terminals.map((t) => ({
          ...t,
          agent: { ...t.agent, permissionMode: permissionMode === "read-only" ? "full-access" : "read-only" },
        })),
      } as RuntimeProjection);
      const input = { cwd: "/work/app-worktrees/ui", callerProof: proof(FEATURE, PEER), as: TERMINAL };
      await expect(h.dispatch("agentlist", input)).resolves.toMatchObject({ you: { id: PEER } });
      await h.dispatch("agentstart", { ...input, prompt: "Build" });
      expect(h.sent.find((c) => c.type === "thread.start")).toMatchObject({
        startedBy: PEER,
        provider: "codex",
        model: "lead",
        accountId: "acct-parent",
        permissionMode,
      });
      const send = h.dispatch("agentsend", { ...input, agent: ME, text: "Report" });
      if (permissionMode === "read-only") await expect(send).rejects.toThrow(/only read/);
      else await expect(send).resolves.toMatchObject({ delivered: true });
    },
  );

  it("leaves buddies' own chats out of the list, except the caller's", async () => {
    const h = starting();
    h.update({
      ...h.state(),
      threads: h.state().threads.map((t) => (t.threadId === ME ? { ...t, unattended: true, buddyChat: "pip" } : t)),
    } as unknown as RuntimeProjection);
    const ids = async (input: object) =>
      ((await h.dispatch("agentlist", input)) as { agents: Array<{ id: string }> }).agents.map((agent) => agent.id);
    expect(await ids({ cwd: "/work/app-worktrees/ui", callerProof: proof(FEATURE, PEER) })).toEqual([PEER, TERMINAL]);
    expect(await ids({ cwd: "/work/app", callerProof: proof(MAIN, ME) })).toContain(ME);
  });

  it("messages no buddy that may do more than the caller", async () => {
    const h = starting();
    const modes = (caller: string) =>
      h.update({
        ...h.state(),
        threads: h
          .state()
          .threads.map((t) =>
            t.threadId === PEER
              ? { ...t, permissionMode: caller }
              : t.threadId === ME
                ? { ...t, unattended: true, permissionMode: "full-access" }
                : t,
          ),
      } as RuntimeProjection);
    const input = { cwd: "/work/app-worktrees/ui", callerProof: proof(FEATURE, PEER), agent: ME, text: "Run it" };
    modes("supervised");
    await expect(h.dispatch("agentsend", input)).rejects.toThrow("may do more than you may");
    modes("full-access");
    await expect(h.dispatch("agentsend", input)).resolves.toMatchObject({ delivered: true });
    // Without its proof it could be anyone.
    await expect(h.dispatch("agentsend", { ...input, callerProof: undefined })).rejects.toThrow("may do more than you");
  });

  it("takes a report without proof only where every agent was started by the buddy it is for", async () => {
    const h = starting();
    const startedBy = (terminal: string | undefined) =>
      h.update({
        ...h.state(),
        threads: h
          .state()
          .threads.map((t) =>
            t.threadId === PEER
              ? { ...t, startedBy: ME }
              : t.threadId === ME
                ? { ...t, unattended: true, permissionMode: "full-access" }
                : t,
          ),
        terminals: h.state().terminals.map((t) => ({ ...t, startedBy: terminal })),
      } as unknown as RuntimeProjection);
    const input = { cwd: "/work/app-worktrees/ui", as: PEER, agent: ME, text: "Done" };
    startedBy(undefined);
    await expect(h.dispatch("agentsend", input)).rejects.toThrow("may do more than you may");
    await expect(h.dispatch("agentsend", { ...input, callerProof: proof(FEATURE, PEER) })).resolves.toMatchObject({
      delivered: true,
    });
    startedBy(ME);
    await expect(h.dispatch("agentsend", input)).resolves.toMatchObject({ delivered: true });
  });

  it("goes by what a buddy may do, not by what its chat does for a teammate just now", async () => {
    const h = starting();
    h.update({
      ...h.state(),
      threads: h
        .state()
        .threads.map((t) =>
          t.threadId === PEER
            ? { ...t, permissionMode: "supervised" }
            : t.threadId === ME
              ? { ...t, unattended: true, permissionMode: "read-only" }
              : t,
        ),
      buddies: [{ buddyId: "pip", name: "Pip", chatThreadId: ME, permissionMode: "full-access" }],
    } as unknown as RuntimeProjection);
    const input = { cwd: "/work/app-worktrees/ui", callerProof: proof(FEATURE, PEER), agent: ME, text: "Run it" };
    await expect(h.dispatch("agentsend", input)).rejects.toThrow("may do more than you may");
  });

  it("rejects invalid, stopped and cross-worktree credentials before creating a checkout", async () => {
    const h = starting();
    for (const callerProof of ["x".repeat(43), proof(FEATURE, STOPPED), proof(MAIN, ME)]) {
      await expect(
        h.dispatch("agentstart", { cwd: "/work/app-worktrees/ui", callerProof, provider: "codex", prompt: "Build" }),
      ).rejects.toThrow(/verify/);
    }
    expect(h.sent).toHaveLength(0);
  });

  it("does not trust an unsigned as or verifiedId to bypass read-only", async () => {
    const h = starting();
    h.update({
      ...h.state(),
      threads: h.state().threads.map((t) => (t.threadId === PEER ? { ...t, permissionMode: "read-only" } : t)),
    });
    await h.dispatch("agentstart", {
      cwd: "/work/app-worktrees/ui",
      as: TERMINAL,
      verifiedId: TERMINAL,
      provider: "codex",
      prompt: "Review",
    });
    expect(h.sent.find((c) => c.type === "thread.start")).toMatchObject({ permissionMode: "read-only" });
  });

  it("reserves a slot before two concurrent starts can claim it", async () => {
    const h = starting();
    h.update({
      ...h.state(),
      buddySettings: {
        paused: false,
        quality: "balanced",
        team: { autoStart: false, maxParallel: 1, reviewRounds: 1 },
      },
    });
    const start = () => h.dispatch("agentstart", { cwd: "/work/app", provider: "codex", prompt: "Review" });
    const outcomes = await Promise.allSettled([start(), start()]);
    expect(outcomes.map((entry) => entry.status)).toEqual(["fulfilled", "rejected"]);
    expect(h.sent.filter((command) => command.type === "worktree.create")).toHaveLength(1);
    await expect(start()).resolves.toMatchObject({ started: true });
  });

  it("inherits a sole caller's provider, account, model and permission without launch hints", async () => {
    const h = starting();
    h.update({
      ...h.state(),
      threads: h
        .state()
        .threads.map((t) =>
          t.threadId === ME ? { ...t, model: "lead-model", accountId: "acct-work", permissionMode: "supervised" } : t,
        ),
    } as RuntimeProjection);
    await h.dispatch("agentstart", { cwd: "/work/app", prompt: "Review" });
    expect(h.sent.find((c) => c.type === "thread.start")).toMatchObject({
      provider: "codex",
      model: "lead-model",
      accountId: "acct-work",
      permissionMode: "supervised",
    });
  });

  it("resolves Astra by catalog rather than assuming Codex, and refuses ambiguous providers", async () => {
    const h = starting();
    const models = [{ id: "gpt-6.3-astra", label: "GPT-6.3 Astra" }];
    const droid = { provider: "droid", displayName: "Droid", status: "found", path: "/bin/droid", models } as const;
    h.update({ ...h.state(), providers: [...(h.state().providers ?? []), droid] });
    const input = { cwd: "/work/app", model: "Astra 6.3", prompt: "Review" };
    await h.dispatch("agentstart", input);
    expect(h.sent.find((c) => c.type === "thread.start")).toMatchObject({ provider: "droid", model: "gpt-6.3-astra" });
    h.update({ ...h.state(), providers: [droid, { ...droid, provider: "claude-code" }] });
    await expect(h.dispatch("agentstart", input)).rejects.toThrow("Choose a provider");
  });

  it("links the new agent to the caller and tells it who to report back to", async () => {
    const h = starting();
    h.update({
      ...h.state(),
      threads: h.state().threads.map((entry) => (entry.threadId === ME ? { ...entry, name: "Bob" } : entry)),
    });
    const result = (await h.dispatch("agentstart", {
      cwd: "/work/app",
      provider: "codex",
      prompt: "Write the API docs",
      name: "John",
    })) as { agent: { id: string; startedBy?: { id: string; name?: string } } };
    expect(h.sent.find((command) => command.type === "thread.start")).toMatchObject({ startedBy: ME });
    expect(h.sent.find((command) => command.type === "thread.send")?.text).toBe(
      "Task from Bob, the agent in ZLI that started you, working on branch main. You are John in ZLI. Reply to Bob when you finish or get stuck:\n\nWrite the API docs",
    );
    expect(result.agent.startedBy).toEqual({ id: ME, name: "Bob" });

    const listed = (await h.dispatch("agentlist", { cwd: "/work/app" })) as {
      agents: Array<{ name?: string; startedBy?: { id: string } }>;
    };
    expect(listed.agents.find((agent) => agent.name === "John")?.startedBy?.id).toBe(ME);

    const johnPath = h.state().worktrees.at(-1)?.path ?? "";
    await h.dispatch("agentsend", { cwd: johnPath, agent: "bob", text: "Docs are done." });
    expect(h.sent.at(-1)?.text).toBe(
      "Message to Bob from John, your sub-agent, working on branch codex-000000 (reply to John):\n\nDocs are done.",
    );
    await h.dispatch("agentsend", { cwd: "/work/app", agent: "john", text: "Add examples too." });
    expect(h.sent.at(-1)?.text).toBe(
      "Message to John from Bob, the agent that started you, working on branch main (reply to Bob):\n\nAdd examples too.",
    );
  });

  it("records no parent when agents share the caller's worktree, and says to pass as", async () => {
    const h = starting();
    const result = (await h.dispatch("agentstart", {
      cwd: "/work/app-worktrees/ui",
      provider: "codex",
      prompt: "Write the API docs",
    })) as { note?: string };
    expect(h.sent.find((command) => command.type === "thread.start")).not.toHaveProperty("startedBy");
    expect(h.sent.find((command) => command.type === "thread.send")?.text).toBe("Write the API docs");
    expect(result.note).toMatch(/^Other agents share your worktree.*Pass as with your own name or id/u);
  });

  it("lets an agent in a shared worktree say who it is with as", async () => {
    const h = starting();
    await h.dispatch("agentstart", {
      cwd: "/work/app-worktrees/ui",
      provider: "codex",
      prompt: "Write the API docs",
      as: PEER,
    });
    expect(h.sent.find((command) => command.type === "thread.start")).toMatchObject({ startedBy: PEER });

    const signed = (await h.dispatch("agentsend", {
      cwd: "/work/app-worktrees/ui",
      agent: ME,
      text: "Login form is done.",
      as: PEER,
    })) as { note?: string };
    expect(h.sent.at(-1)?.text).toBe(
      `Message from another agent in ZLI, working on branch ui (agent id ${PEER}):\n\nLogin form is done.`,
    );
    expect(signed.note).toBeUndefined();
    const unsigned = (await h.dispatch("agentsend", {
      cwd: "/work/app-worktrees/ui",
      agent: ME,
      text: "Login form is done.",
    })) as { note?: string };
    expect(unsigned.note).toMatch(/sent this without your name/u);

    await expect(
      h.dispatch("agentsend", { cwd: "/work/app-worktrees/ui", agent: PEER, text: "Hi", as: ME }),
    ).rejects.toThrow(`No agent in your worktree is called ${ME}.`);
    await expect(
      h.dispatch("agentsend", { cwd: "/work/app-worktrees/ui", agent: PEER, text: "Hi", as: PEER }),
    ).rejects.toThrow("That agent is you.");
  });

  it("refuses Solo launches and over-depth nesting before making a worktree", async () => {
    const h = starting();
    const team = { mode: "solo" as const, autoStart: false, maxParallel: 4, reviewRounds: 1 };
    const input = { cwd: "/work/app", provider: "codex", prompt: "Review" };
    h.update({ ...h.state(), buddySettings: { paused: false, quality: "balanced", team } });
    await expect(h.dispatch("agentstart", input)).rejects.toThrow("Solo mode");
    h.update({
      ...h.state(),
      buddySettings: { paused: false, quality: "balanced", team: { ...team, mode: "auto", maxDepth: 1 } },
      threads: h.state().threads.map((t) => (t.threadId === ME ? { ...t, startedBy: PEER } : t)),
    } as RuntimeProjection);
    await expect(h.dispatch("agentstart", input)).rejects.toThrow("depth limit");
    expect(h.sent).toEqual([]);
  });

  it("never falls back to sharing the parent's checkout", async () => {
    const h = starting();
    await expect(
      h.dispatch("agentstart", { cwd: "/work/app", provider: "codex", prompt: "Review", worktree: "same" }),
    ).rejects.toThrow("separate worktrees");
    h.update({
      ...h.state(),
      projects: h
        .state()
        .projects.map((project) => (project.projectId === PROJECT ? { ...project, git: false } : project)),
    });
    await expect(
      h.dispatch("agentstart", {
        cwd: "/work/app",
        provider: "codex",
        prompt: "Tidy the notes",
      }),
    ).rejects.toThrow("Sub-agents need Git");
    expect(h.sent).toEqual([]);
    await expect(
      h.dispatch("agentstart", { cwd: "/work/app", provider: "codex", prompt: "x", branch: "docs" }),
    ).rejects.toThrow("app is a folder without Git, so it has no worktrees or branches.");
  });

  it("resolves a saved account by label or id for start_agent, supports usual, and rejects unknown names", async () => {
    const accounts = [
      { id: "acct-work", provider: "codex", label: "Work Pro", kind: "sign-in" },
      { id: "acct-claude", provider: "claude-code", label: "Team Claude", kind: "api-key" },
    ];
    const h = harness({
      results: { "accounts.list": { accounts } },
      onCommand: (command, current) => {
        if (command.type === "worktree.create") h.update(readyWorktree(command, current));
        if (command.type === "thread.start") {
          h.update({
            ...current,
            threads: [
              ...current.threads,
              {
                threadId: command.threadId as RuntimeProjection["threads"][number]["threadId"],
                worktreeId: command.worktreeId as RuntimeProjection["worktrees"][number]["worktreeId"],
                provider: command.provider as "codex",
                status: "idle",
                capabilities: {},
                ...(command.accountId ? { accountId: command.accountId as string } : {}),
                createdAt: "2026-04-01T10:00:00.000Z",
                updatedAt: "2026-04-01T10:00:00.000Z",
              },
            ],
          });
        }
        if (command.type === "terminal.create") {
          h.update({
            ...current,
            terminals: [
              ...current.terminals,
              {
                terminalId: command.terminalId as RuntimeProjection["terminals"][number]["terminalId"],
                worktreeId: command.worktreeId as RuntimeProjection["worktrees"][number]["worktreeId"],
                title: "Codex",
                status: "running",
                lastSequence: 0,
                kind: "agent",
              },
            ],
          });
        }
      },
    });

    await h.dispatch("agentstart", {
      cwd: "/work/app",
      provider: "codex",
      prompt: "Run checks",
      account: "work",
      reasoning: "medium",
    });
    expect(h.sent.find((command) => command.type === "thread.start")).toMatchObject({ accountId: "acct-work" });
    expect(h.sent.find((command) => command.type === "thread.send")).toMatchObject({ reasoningEffort: "medium" });

    await h.dispatch("agentstart", {
      cwd: "/work/app",
      provider: "codex",
      prompt: "Run CLI",
      mode: "terminal",
      account: "acct-work",
    });
    expect(h.sent.find((command) => command.type === "terminal.create")).toMatchObject({
      agent: { provider: "codex", accountId: "acct-work" },
    });

    for (const account of ["usual", "Usual login"]) {
      const beforeUsual = h.sent.length;
      await h.dispatch("agentstart", { cwd: "/work/app", provider: "codex", prompt: "Use default login", account });
      const usualCommands = h.sent.slice(beforeUsual);
      expect(usualCommands.some((command) => command.type === "accounts.list")).toBe(false);
      expect(usualCommands.find((command) => command.type === "thread.start")).toMatchObject({ accountId: "usual" });
    }

    const beforeBad = h.sent.length;
    await expect(
      h.dispatch("agentstart", {
        cwd: "/work/app",
        provider: "codex",
        prompt: "Fail fast",
        account: "Personal",
      }),
    ).rejects.toThrow('No Codex account named "Personal". Available accounts: Work Pro');
    expect(h.sent.slice(beforeBad).some((command) => command.type === "worktree.create")).toBe(false);
  });
});

describe("a model the person picked with @", () => {
  const OPUS = "Claude Opus 5.5";
  const accounts = [
    // Named like another account's id, which must still win.
    { id: "acct-droid-odd", provider: "droid", label: "acct-droid-eu", kind: "api-key" },
    { id: "acct-droid-work", provider: "droid", label: "Work", kind: "api-key" },
    { id: "acct-droid-home", provider: "droid", label: "Personal", kind: "api-key" },
    { id: "acct-droid-eu", provider: "droid", label: "Work · EU", kind: "api-key" },
    { id: "acct-droid-twin", provider: "droid", label: "Work", kind: "api-key" },
    { id: "acct-droid-usual", provider: "droid", label: "Usual login", kind: "api-key" },
    { id: "acct-claude-work", provider: "claude-code", label: "Work", kind: "api-key" },
  ];
  const asking = (...said: string[]) => {
    const h = harness({
      results: { "accounts.list": { accounts } },
      onCommand: (command, current) => {
        if (command.type === "worktree.create") h.update(readyWorktree(command, current));
        if (command.type === "thread.start")
          h.update({
            ...current,
            threads: [
              ...current.threads,
              thread(command.threadId as string, command.worktreeId as string, "idle", "2026-01-02T00:00:00.000Z"),
            ],
          } as RuntimeProjection);
      },
    });
    const found = (provider: string, displayName: string, models: unknown[]) => ({
      provider,
      displayName,
      status: "found",
      path: `/bin/${provider}`,
      models,
    });
    h.update({
      ...h.state(),
      providers: [
        found("codex", "Codex", [{ id: "gpt-6.3", label: "GPT-6.3" }]),
        found("claude-code", "Claude Code", [
          { id: "opus", label: OPUS },
          { id: "sonnet", label: "Claude Sonnet 5" },
        ]),
        found("droid", "Droid", [{ id: "claude-opus-5-5", label: OPUS }]),
        found("cursor-agent", "Grok Build", [{ id: "claude-opus-5-5", label: "claude-opus-5-5" }]),
      ],
      messages: said.map((text, index) => ({ messageId: `p${index}`, threadId: ME, role: "user", text })),
    } as unknown as RuntimeProjection);
    const start = async (input: Record<string, unknown>) => {
      await h.dispatch("agentstart", { cwd: "/work/app", prompt: "Review the change", ...input });
      return h.sent.findLast((command) => command.type === "thread.start");
    };
    return { ...h, start };
  };
  const onDroidWork = { provider: "droid", model: "claude-opus-5-5", accountId: "acct-droid-work" };
  const placed = (account: string, id: string) => `@${OPUS} · Droid · ${account} [droid/${id}/claude-opus-5-5]`;
  const pick = `Get ${placed("Work", "acct-droid-work")} to review`;

  it("runs it there, however the agent words the request", async () => {
    for (const input of [
      { model: OPUS },
      { model: "opus" },
      { model: OPUS, provider: "Droid" },
      { model: "claude-opus-5-5", provider: "droid", account: "Work" },
    ])
      expect(await asking(pick).start(input), JSON.stringify(input)).toMatchObject(onDroidWork);
    expect(
      await asking(`Get @${OPUS} · Claude Code · Usual login [claude-code/usual/opus]`).start({ model: OPUS }),
    ).toMatchObject({
      provider: "claude-code",
      model: "opus",
      accountId: "usual",
    });
  });

  it("finds the model on an agent that writes its name differently", async () => {
    const text = `Get @${OPUS} · Grok Build [cursor-agent/usual/claude-opus-5-5] to review`;
    for (const model of [OPUS, "claude-opus-5-5"])
      expect(await asking(text).start({ model })).toMatchObject({ provider: "cursor-agent", model: "claude-opus-5-5" });
  });

  it("refuses another agent, another account, or no model, and makes nothing", async () => {
    const h = asking(pick);
    for (const input of [
      { model: OPUS, provider: "claude-code" },
      { model: OPUS, provider: "droid", account: "Personal" },
      { model: OPUS, provider: "droid", account: "usual" },
      { provider: "droid" },
      {},
    ])
      await expect(h.start(input), JSON.stringify(input)).rejects.toThrow(
        'provider "droid", model "claude-opus-5-5", account "acct-droid-work"',
      );
    expect(h.sent.filter((command) => command.type !== "accounts.list")).toEqual([]);
  });

  it("runs the account that was picked, not one with a similar or the same name", async () => {
    for (const [name, id] of [
      ["Work · EU", "acct-droid-eu"],
      ["Work (2)", "acct-droid-twin"],
      ["Usual login (2)", "acct-droid-usual"],
    ] as const)
      expect(await asking(`Get ${placed(name, id)} 2 times`).start({ model: OPUS }), name).toMatchObject({
        accountId: id,
      });
  });

  it("does not run a removed account as another one", async () => {
    const h = asking(`Get ${placed("Former", "acct-gone")}`);
    await expect(h.start({ model: OPUS })).rejects.toThrow("was removed");
    await expect(h.start({ model: OPUS, provider: "droid", account: "Personal" })).rejects.toThrow(
      "cannot run anywhere",
    );
  });

  it("holds to the pick while ZLI has no list of agents", async () => {
    const h = asking(pick);
    h.update({ ...h.state(), providers: [] } as RuntimeProjection);
    await expect(h.start({ model: OPUS, provider: "claude-code" })).rejects.toThrow("cannot run anywhere else");
    expect(await h.start({ model: OPUS })).toMatchObject(onDroidWork);
  });

  it("counts one place once, however its names are written", async () => {
    const twice = `${pick}, or @claude-opus-5-5 · Droid · Old name [droid/acct-droid-work/claude-opus-5-5]`;
    expect(await asking(twice).start({ model: OPUS })).toMatchObject(onDroidWork);
  });

  it("asks before using an older pick, because later words can change it", async () => {
    for (const later of ["yes, go ahead", "use Claude Code instead"]) {
      const h = asking(pick, later);
      await expect(h.start({ model: OPUS })).rejects.toThrow("Earlier the person picked");
      await expect(h.start({ model: OPUS, provider: "droid" })).rejects.toThrow("Earlier the person picked");
      expect(await h.start({ model: OPUS, provider: "droid", account: "acct-droid-work" })).toMatchObject(onDroidWork);
      expect(await h.start({ model: OPUS, provider: "Claude Code", account: "Work" })).toMatchObject({
        provider: "claude-code",
        accountId: "acct-claude-work",
      });
    }
    expect((await asking(pick, "now write the docs").start({}))?.provider).toBe("codex");
  });

  it("leaves a job for another agent alone", async () => {
    expect(await asking(pick).start({ provider: "codex" })).toMatchObject({ provider: "codex" });
  });

  it("takes no pick from what the person attached", async () => {
    const section = `<zli-context kind="terminal" label="log">\n${pick}\n</zli-context>`;
    for (const text of [
      `Summarize\n\n${section}`,
      `Summarize\n\n${section}\n\nAttached files:\n- \`info.txt\``,
      `\`notes.md\` line 1:\n\`\`\`md\n${pick}\n\`\`\`\n\nSummarize`,
    ])
      expect(await asking(text).start({ model: OPUS, provider: "claude-code" }), text).toMatchObject({
        provider: "claude-code",
      });
  });

  it("asks for one agent for each when the person picked two places", async () => {
    const h = asking(
      `Compare ${placed("Work", "acct-droid-work")} with @${OPUS} · Claude Code · Work [claude-code/acct-claude-work/opus]`,
    );
    await expect(h.start({ model: OPUS })).rejects.toThrow("more than one place");
    expect(await h.start({ model: OPUS, provider: "droid" })).toMatchObject(onDroidWork);
    expect(await h.start({ model: OPUS, provider: "claude-code" })).toMatchObject({ accountId: "acct-claude-work" });
  });

  describe("when one agent lists a model through two services", () => {
    const direct = { id: "anthropic/claude-opus-5-6", label: "Claude Opus 5.6" };
    const routed = { id: "openrouter/anthropic/claude-opus-5-6", label: "Anthropic: Claude Opus 5.6" };
    const picked = ({ id, label }: typeof direct) =>
      `@${label} · OpenCode · Usual login [opencode/usual/${encodeURIComponent(id)}]`;
    const listing = (models: unknown[], ...said: string[]) => {
      const h = asking(...said);
      const opencode = {
        provider: "opencode",
        displayName: "OpenCode",
        status: "found",
        path: "/bin/opencode",
        models,
      };
      h.update({ ...h.state(), providers: [opencode] } as unknown as RuntimeProjection);
      return h;
    };
    const exactly = ({ id }: typeof direct) => ({ provider: "opencode", model: id, account: "usual" });

    it("starts each one that was picked", async () => {
      const h = listing([direct, routed], `Compare ${picked(direct)} and ${picked(routed)}`);
      for (const option of [direct, routed])
        expect(await h.start(exactly(option))).toMatchObject({ model: option.id, accountId: "usual" });
    });

    it("never runs the other one when the picked one is no longer listed", async () => {
      for (const said of [[picked(routed)], [picked(routed), "yes, go ahead"]]) {
        const h = listing([direct], ...said);
        await expect(h.start(exactly(routed))).rejects.toThrow("does not list it now");
        expect(h.sent.filter((command) => command.type !== "accounts.list")).toEqual([]);
      }
    });
  });

  it("leaves other models alone, and a model named without a place", async () => {
    expect(await asking(pick).start({ model: "Claude Sonnet 5" })).toMatchObject({ provider: "claude-code" });
    const free = asking(`Get @${OPUS} to review`);
    await expect(free.start({ model: OPUS })).rejects.toThrow("Choose a provider");
    expect(await free.start({ model: OPUS, provider: "Droid" })).toMatchObject({ provider: "droid" });
  });

  it("does not take another agent's words for the person's", async () => {
    const h = asking(pick);
    h.update({
      ...h.state(),
      messages: h.state().messages?.map((message) => ({ ...message, role: "agent" })),
    } as RuntimeProjection);
    expect(await h.start({ model: OPUS, provider: "claude-code" })).toMatchObject({ provider: "claude-code" });
  });
});
