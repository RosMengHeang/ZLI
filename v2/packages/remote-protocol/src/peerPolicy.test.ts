import {
  CommandId,
  EnvironmentId,
  MOVE_COMMAND_TYPES,
  type PeerGrant,
  ProjectId,
  RuntimeProjection,
  removeSession,
  TerminalId,
  ThreadId,
  WorktreeId,
} from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { checkPeerMessage, filterProjectionForGrant, filterServerMessageForGrant } from "./peerPolicy.js";
import { decodePeerInvite, encodePeerInvite, keyFingerprint } from "./peerProtocol.js";
import { normalizeRelayUrl } from "./relayProtocol.js";

const ENV_ID = EnvironmentId.parse("00000000-0000-4000-8000-00000000e001");
const PROJ_A = ProjectId.parse("00000000-0000-4000-8000-00000000a001");
const PROJ_B = ProjectId.parse("00000000-0000-4000-8000-00000000b001");
const WT_A = WorktreeId.parse("00000000-0000-4000-8000-00000000a002");
const WT_B = WorktreeId.parse("00000000-0000-4000-8000-00000000b002");
const THREAD_A = ThreadId.parse("00000000-0000-4000-8000-00000000a003");
const THREAD_B = ThreadId.parse("00000000-0000-4000-8000-00000000b003");
const THREAD_NEW = ThreadId.parse("00000000-0000-4000-8000-00000000a009");
const TERM_1 = TerminalId.parse("00000000-0000-4000-8000-00000000a005");
const CMD_1 = CommandId.parse("00000000-0000-4000-8000-00000000c001");
const CMD_2 = CommandId.parse("00000000-0000-4000-8000-00000000c002");
const CMD_3 = CommandId.parse("00000000-0000-4000-8000-00000000c003");
const CMD_4 = CommandId.parse("00000000-0000-4000-8000-00000000c004");
const CMD_5 = CommandId.parse("00000000-0000-4000-8000-00000000c005");

function sampleProjection(): RuntimeProjection {
  return RuntimeProjection.parse({
    environment: {
      environmentId: ENV_ID,
      label: "Mac mini",
      protocolVersion: 1,
      capabilities: { terminals: true, browser: true, worktrees: true },
    },
    projects: [
      { projectId: PROJ_A, name: "alpha-app", path: "/Users/dev/alpha-app" },
      { projectId: PROJ_B, name: "secret-repo", path: "/Users/dev/secret-repo" },
    ],
    worktrees: [
      {
        worktreeId: WT_A,
        projectId: PROJ_A,
        branch: "main",
        path: "/Users/dev/alpha-app",
        kind: "checkout",
        status: "ready",
      },
      {
        worktreeId: WT_B,
        projectId: PROJ_B,
        branch: "main",
        path: "/Users/dev/secret-repo",
        kind: "checkout",
        status: "ready",
      },
    ],
    threads: [
      {
        threadId: THREAD_A,
        worktreeId: WT_A,
        provider: "codex",
        status: "idle",
        capabilities: {},
      },
      {
        threadId: THREAD_B,
        worktreeId: WT_B,
        provider: "codex",
        status: "idle",
        capabilities: {},
      },
    ],
    terminals: [
      {
        terminalId: TERM_1,
        worktreeId: WT_A,
        title: "zsh",
        status: "running",
        lastSequence: 0,
      },
    ],
    browserTabs: [],
    devServers: [],
    attention: [],
    lastSequence: 5,
  });
}

describe("peer protocol helpers", () => {
  it("encodes and decodes one-time peer invitation codes and normalizes relay URLs", () => {
    const key = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    const secret = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBA";
    const inviteId = "CCCCCCCCCCCCCCCCCCCCCA";
    const encoded = encodePeerInvite({
      v: 1,
      hostName: "Mac mini",
      hostPlatform: "macos",
      hosts: ["192.168.1.42"],
      port: 47322,
      relayUrl: "wss://relay.example.com/relay",
      relayRoom: "room_1234567890abcdef",
      key,
      inviteId,
      secret,
      expiresAt: Date.now() + 60_000,
    });
    expect(encoded.startsWith("zli-peer:")).toBe(true);
    const decoded = decodePeerInvite(`  ${encoded}\n`);
    expect(decoded.hostName).toBe("Mac mini");
    expect(decoded.hostPlatform).toBe("macos");
    expect(keyFingerprint(key)).toMatch(/^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/u);
    expect(normalizeRelayUrl("https://relay.example.com/")).toBe("wss://relay.example.com/relay");
    expect(normalizeRelayUrl("ws://127.0.0.1:47325/relay")).toBe("ws://127.0.0.1:47325/relay");
  });
});

describe("filterProjectionForGrant", () => {
  it("strips unauthorized projects, worktrees, threads, and terminals under project grants", () => {
    const filtered = filterProjectionForGrant(sampleProjection(), {
      mode: "projects",
      projectIds: [PROJ_A],
      permission: "collaborate",
    });
    expect(filtered.projects.map((p) => p.projectId)).toEqual([PROJ_A]);
    expect(filtered.worktrees.map((w) => w.worktreeId)).toEqual([WT_A]);
    expect(filtered.threads.map((t) => t.threadId)).toEqual([THREAD_A]);
    expect(filtered.terminals).toEqual([]);
    expect(filtered.environment.capabilities.terminals).toBe(false);
  });

  it("drops unauthorized server events and terminal streams under project grants", () => {
    const proj = sampleProjection();
    const grant = { mode: "projects" as const, projectIds: [PROJ_A], permission: "read" as const };
    expect(
      filterServerMessageForGrant(
        { type: "terminal.stream", message: { terminalId: TERM_1, sequence: 1, data: "hi" } },
        grant,
        proj,
      ),
    ).toBeUndefined();
    expect(
      filterServerMessageForGrant(
        {
          type: "event",
          envelope: {
            sequence: 6,
            timestamp: "2026-01-01T00:00:01.000Z",
            event: { type: "thread.status", threadId: THREAD_B, status: "working" },
          },
        },
        grant,
        proj,
      ),
    ).toBeUndefined();
    expect(
      filterServerMessageForGrant(
        {
          type: "event",
          envelope: {
            sequence: 7,
            timestamp: "2026-01-01T00:00:02.000Z",
            event: { type: "thread.status", threadId: THREAD_A, status: "working" },
          },
        },
        grant,
        proj,
      ),
    ).toBeDefined();
  });
});

describe("checkPeerMessage", () => {
  const proj = sampleProjection();

  it("enforces read-only project grant strictly", () => {
    const grant = { mode: "projects" as const, projectIds: [PROJ_A], permission: "read" as const };
    expect(
      checkPeerMessage(
        {
          type: "command",
          request: { protocolVersion: 1, commandId: CMD_1, command: { type: "files.list", worktreeId: WT_A } },
        },
        grant,
        proj,
      ).kind,
    ).toBe("forward");
    expect(
      checkPeerMessage(
        {
          type: "command",
          request: { protocolVersion: 1, commandId: CMD_2, command: { type: "files.list", worktreeId: WT_B } },
        },
        grant,
        proj,
      ),
    ).toMatchObject({ kind: "reject", commandId: CMD_2 });
    expect(
      checkPeerMessage(
        {
          type: "command",
          request: {
            protocolVersion: 1,
            commandId: CMD_3,
            command: { type: "files.write", worktreeId: WT_A, path: "a.txt", content: "x", expectedVersion: "v1" },
          },
        },
        grant,
        proj,
      ),
    ).toMatchObject({ kind: "reject", commandId: CMD_3 });
  });

  it("enforces collaborate project grant while blocking terminals, arbitrary paths, full-access agents, and other projects", () => {
    const grant = { mode: "projects" as const, projectIds: [PROJ_A], permission: "collaborate" as const };

    const start = (permissionMode?: string) =>
      checkPeerMessage(
        {
          type: "command",
          request: {
            protocolVersion: 1,
            commandId: CMD_2,
            command: {
              type: "thread.start",
              threadId: THREAD_NEW,
              worktreeId: WT_A,
              cwd: "/Users/dev/alpha-app",
              provider: "codex",
              ...(permissionMode ? { permissionMode } : {}),
            },
          },
        },
        grant,
        proj,
      );
    expect(start("supervised").kind).toBe("forward");
    expect(start("full-access")).toMatchObject({ kind: "reject", commandId: CMD_2 });
    // With no mode named, the runtime would start the agent with full access.
    expect(start()).toMatchObject({ kind: "reject", commandId: CMD_2 });

    // Terminal creation & attach blocked
    expect(
      checkPeerMessage(
        {
          type: "command",
          request: {
            protocolVersion: 1,
            commandId: CMD_3,
            command: {
              type: "terminal.create",
              terminalId: TERM_1,
              worktreeId: WT_A,
              cwd: "/Users/dev/alpha-app",
              shell: "/bin/zsh",
              title: "zsh",
              cols: 80,
              rows: 24,
            },
          },
        },
        grant,
        proj,
      ),
    ).toMatchObject({ kind: "reject", commandId: CMD_3 });
    expect(checkPeerMessage({ type: "terminal.attach", terminalId: TERM_1, afterSequence: 0 }, grant, proj).kind).toBe(
      "invalid",
    );

    // Registering new host folder blocked
    expect(
      checkPeerMessage(
        {
          type: "command",
          request: { protocolVersion: 1, commandId: CMD_4, command: { type: "project.register", path: "/etc" } },
        },
        grant,
        proj,
      ),
    ).toMatchObject({ kind: "reject", commandId: CMD_4 });

    // Arbitrary host image path blocked
    expect(
      checkPeerMessage(
        {
          type: "command",
          request: {
            protocolVersion: 1,
            commandId: CMD_5,
            command: { type: "files.readImage", worktreeId: WT_A, path: "/Users/dev/secret-repo/a.png" },
          },
        },
        grant,
        proj,
      ),
    ).toMatchObject({ kind: "reject", commandId: CMD_5 });
  });

  it("keeps the Primary's watch over the host's chats to the host", () => {
    const commands = [
      { type: "buddies.watch.set", on: true },
      { type: "buddies.watch.offered" },
      { type: "buddies.watch.mute", threadId: THREAD_A, muted: true },
      { type: "buddies.follow.set", follow: { followId: "f", watch: THREAD_A, note: "" } },
      { type: "buddies.follow.remove", followId: "f" },
      { type: "buddies.manage.set", threadId: THREAD_A },
      { type: "buddies.manage.remove", threadId: THREAD_A },
      { type: "buddies.manage.stop" },
      { type: "buddies.manage.step", chat: THREAD_A, step: "turn:1" },
      { type: "buddy.report.post", buddyId: "p", messageId: "m", text: "x", report: { items: [] } },
      { type: "buddy.report.settle", messageId: "m", itemId: "i", settled: "Done" },
      { type: "buddy.report.pass", messageId: "m", itemId: "i", send: true },
    ];
    const grants: PeerGrant[] = [{ mode: "projects", projectIds: [PROJ_A], permission: "collaborate" }];
    for (const grant of [...grants, { mode: "full" as const }])
      for (const command of commands) {
        const message = { type: "command", request: { protocolVersion: 1, commandId: CMD_1, command } };
        expect(checkPeerMessage(message, grant, proj).kind, command.type).toBe("reject");
      }
    const follows = [{ followId: "f", watch: THREAD_A, note: "", at: "2026-12-28T09:00:00Z" }];
    const managed = [{ chat: THREAD_A, at: "2026-12-28T09:00:00Z" }];
    for (const grant of [...grants, { mode: "full" as const }])
      expect(filterProjectionForGrant({ ...proj, follows, managed }, grant)).toMatchObject(
        grant.mode === "full" ? { follows: [], managed: [] } : {},
      );
    expect(filterProjectionForGrant({ ...proj, follows, managed }, grants[0] as PeerGrant)).not.toHaveProperty(
      "managed",
    );
  });

  it("reads steps only of chats the grant covers, and refuses a list that names any other", () => {
    const message = (threadIds: string[]) => ({
      type: "command",
      request: { protocolVersion: 1, commandId: CMD_1, command: { type: "thread.steps", threadIds } },
    });
    const read = (threadIds: string[], grant: PeerGrant) => checkPeerMessage(message(threadIds), grant, proj).kind;
    for (const permission of ["read", "collaborate"] as const) {
      const grant = { mode: "projects" as const, projectIds: [PROJ_A], permission };
      expect(read([THREAD_A], grant)).toBe("forward");
      for (const threadIds of [[THREAD_B], [THREAD_A, THREAD_B], [WT_B]]) expect(read(threadIds, grant)).toBe("reject");
      // Before the host's desktop knows its chats, none can be checked.
      expect(checkPeerMessage(message([THREAD_A]), grant, undefined).kind).toBe("reject");
    }
    expect(read([THREAD_B], { mode: "full" })).toBe("forward");
  });

  it("starts agents on a saved login only when the project's agents already run on it", () => {
    const grant = { mode: "projects" as const, projectIds: [PROJ_A], permission: "collaborate" as const };
    const accountId = (id: string) => ({ accountId: id });
    const host = RuntimeProjection.parse({
      ...proj,
      threads: proj.threads.map((thread) => ({
        ...thread,
        ...accountId(thread.threadId === THREAD_A ? "shared" : "private"),
      })),
    });
    const start = (extra: Record<string, unknown>, by: PeerGrant = grant) =>
      checkPeerMessage(
        {
          type: "command",
          request: {
            protocolVersion: 1,
            commandId: CMD_1,
            command: {
              type: "thread.start",
              threadId: THREAD_NEW,
              worktreeId: WT_A,
              cwd: "/Users/dev/alpha-app",
              provider: "codex",
              permissionMode: "supervised",
              ...extra,
            },
          },
        },
        by,
        host,
      ).kind;
    expect(start({})).toBe("forward");
    // Switching a chat's model sends the login it runs on.
    expect(start(accountId("shared"))).toBe("forward");
    // One the host saved, one another project runs on, and the project's own for another agent.
    expect(start(accountId("saved"))).toBe("reject");
    expect(start(accountId("private"))).toBe("reject");
    expect(start({ ...accountId("shared"), provider: "claude-code" })).toBe("reject");
    expect(start(accountId("saved"), { mode: "full" })).toBe("forward");
  });

  describe("under a collaborate share, a buddy's work", () => {
    const shared = { mode: "projects" as const, projectIds: [PROJ_A], permission: "collaborate" as const };
    const BUDDY = ThreadId.parse("00000000-0000-4000-8000-00000000a011");
    const HELPER = ThreadId.parse("00000000-0000-4000-8000-00000000a012");
    const WT_BUDDY = WorktreeId.parse("00000000-0000-4000-8000-00000000a013");
    const HELPER_TERM = TerminalId.parse("00000000-0000-4000-8000-00000000a014");
    const SESSION = "00000000-0000-4000-8000-00000000a015";
    const chat = proj.threads[0] as RuntimeProjection["threads"][number];
    const shell = proj.terminals[0] as RuntimeProjection["terminals"][number];
    const checkout = proj.worktrees[0] as RuntimeProjection["worktrees"][number];
    const request = (requestId: string, threadId: ThreadId) =>
      ({ requestId, threadId, kind: "approval", payload: {} }) as const;
    /** The person's chat and the Primary buddy share the checkout; another buddy has a worktree of its own. */
    const host: RuntimeProjection = {
      ...proj,
      worktrees: [
        ...proj.worktrees,
        {
          ...checkout,
          worktreeId: WT_BUDDY,
          kind: undefined,
          branch: "builder/login",
          path: "/Users/dev/alpha-app-worktrees/login",
        },
      ],
      threads: [
        ...proj.threads,
        { ...chat, threadId: BUDDY, worktreeId: WT_BUDDY, unattended: true },
        // Started by a terminal agent the buddy started.
        { ...chat, threadId: HELPER, startedBy: HELPER_TERM },
      ],
      terminals: [
        ...proj.terminals,
        { ...shell, terminalId: HELPER_TERM, kind: "agent", agent: { provider: "codex" }, startedBy: BUDDY },
      ],
      requests: [request("own", THREAD_A), request("buddy", BUDDY), request("elsewhere", THREAD_B)],
    };
    const send = (command: Record<string, unknown>, grant: PeerGrant = shared, projection = host) =>
      checkPeerMessage(
        { type: "command", request: { protocolVersion: 1, commandId: CMD_1, command } },
        grant,
        projection,
      ).kind;
    const start = {
      type: "thread.start",
      threadId: THREAD_NEW,
      worktreeId: WT_A,
      cwd: "/Users/dev/alpha-app",
      provider: "codex",
      permissionMode: "supervised",
    };
    const respond = { type: "thread.respond", decision: { approved: true } };

    it("can be read, but its chat and the agents it started take no messages or control", () => {
      for (const command of [
        { type: "thread.send", text: "Run this" },
        { type: "thread.stop" },
        { ...respond, requestId: "buddy" },
      ]) {
        expect(send({ ...command, threadId: BUDDY }), command.type).toBe("reject");
        expect(send({ ...command, threadId: BUDDY }, { mode: "full" }), command.type).toBe("forward");
      }
      expect(send({ type: "thread.send", threadId: HELPER, text: "Run this" })).toBe("reject");
      expect(send({ type: "thread.send", threadId: THREAD_A, text: "Run this" })).toBe("forward");
      expect(send({ type: "thread.send", threadId: THREAD_A, text: "Hi", fromThreadId: BUDDY })).toBe("reject");
      expect(send({ type: "files.read", worktreeId: WT_BUDDY, path: "a.txt" })).toBe("forward");
    });

    it("cannot be answered by naming a chat the peer may use", () => {
      for (const requestId of ["buddy", "elsewhere", "missing"]) {
        expect(send({ ...respond, threadId: THREAD_A, requestId }), requestId).toBe("reject");
        expect(send({ type: "thread.user-input", threadId: THREAD_A, requestId, answers: {} }), requestId).toBe(
          "reject",
        );
      }
      expect(send({ ...respond, threadId: THREAD_A, requestId: "own" })).toBe("forward");
    });

    it("cannot be deleted through a session the peer added a chat to", () => {
      // A chat without a session is deleted by its own id, and one session can hold several.
      for (const sessionId of [BUDDY, HELPER_TERM, THREAD_B]) {
        expect(send({ ...start, sessionId }), sessionId).toBe("reject");
        const joined = { ...host, threads: [{ ...chat, threadId: THREAD_NEW, sessionId }, ...host.threads] };
        expect(send({ type: "session.delete", sessionId }, shared, joined as RuntimeProjection), sessionId).toBe(
          "reject",
        );
      }
      const mine = { ...host, threads: [{ ...chat, threadId: THREAD_NEW, sessionId: SESSION }, ...host.threads] };
      expect(send({ type: "session.delete", sessionId: SESSION }, shared, mine as RuntimeProjection)).toBe("forward");
      expect(send({ ...start, sessionId: SESSION })).toBe("forward");
      expect(send({ type: "session.delete", sessionId: THREAD_A })).toBe("forward");
    });

    it("cannot be named by a new chat, which cannot pass as a buddy either", () => {
      for (const link of ["startedBy", "forkOf", "joins", "continues"])
        for (const id of [BUDDY, HELPER, THREAD_B]) expect(send({ ...start, [link]: id }), link).toBe("reject");
      expect(send({ ...start, joins: THREAD_A })).toBe("forward");
      expect(send({ ...start, unattended: true })).toBe("reject");
      expect(send({ ...start, buddyChat: "b" })).toBe("reject");
      expect(send({ ...start, judging: true })).toBe("reject");
      // Switching a chat's model names the agent that started it again, and that can be a terminal agent.
      const terminals = host.terminals.map((entry) => ({ ...entry, startedBy: undefined }));
      expect(send({ ...start, startedBy: HELPER_TERM }, shared, { ...host, terminals })).toBe("forward");
      expect(send({ ...start, startedBy: HELPER_TERM })).toBe("reject");
    });

    it("keeps its worktree, while the project's own checkout stays open to everyone", () => {
      const remove = { type: "worktree.remove", force: true };
      const write = { type: "files.write", path: "a.txt", content: "x", expectedVersion: "v1" };
      const merge = { type: "review.merge", worktreeId: WT_A, targetRef: "builder/login" };
      for (const command of [
        remove,
        { type: "worktree.archive" },
        { type: "worktree.cancel" },
        { type: "worktree.retry" },
        write,
      ])
        expect(send({ ...command, worktreeId: WT_BUDDY }), command.type).toBe("reject");
      expect(send({ ...start, worktreeId: WT_BUDDY, cwd: "/Users/dev/alpha-app-worktrees/login" })).toBe("reject");
      // A merge changes the worktree that has the target branch, not the one it names.
      expect(send(merge)).toBe("reject");
      expect(send({ ...merge, worktreeId: WT_BUDDY, targetRef: "main" })).toBe("forward");
      const withPrimary = {
        ...host,
        threads: host.threads.map((entry) => (entry.threadId === THREAD_A ? { ...entry, unattended: true } : entry)),
      } as RuntimeProjection;
      expect(send({ ...write, worktreeId: WT_A }, shared, withPrimary)).toBe("forward");
      expect(send({ ...remove, worktreeId: WT_A }, shared, withPrimary)).toBe("reject");
      expect(send({ ...remove, worktreeId: WT_A }, shared, proj)).toBe("forward");
    });

    it("leaves a chat that moved out of a folder that is gone to the peer", () => {
      const OLD = ThreadId.parse("00000000-0000-4000-8000-00000000a016");
      const removed = WorktreeId.parse("00000000-0000-4000-8000-00000000a017");
      const past = { ...chat, threadId: OLD, worktreeId: removed, sessionId: SESSION };
      const now = { ...chat, threadId: THREAD_NEW, sessionId: SESSION, continues: OLD };
      const moved = { ...host, threads: [...host.threads, past, now] } as RuntimeProjection;
      const NEXT = "00000000-0000-4000-8000-00000000a018";
      for (const continues of [THREAD_NEW, OLD])
        expect(send({ ...start, threadId: NEXT, sessionId: SESSION, continues }, shared, moved)).toBe("forward");
      expect(send({ type: "session.delete", sessionId: SESSION }, shared, moved)).toBe("forward");
      // With nothing left to show whose it was, the session stays closed.
      const orphan = { ...host, threads: [...host.threads, past] } as RuntimeProjection;
      expect(send({ ...start, sessionId: SESSION, continues: OLD }, shared, orphan)).toBe("reject");
      expect(send({ type: "session.delete", sessionId: SESSION }, shared, orphan)).toBe("reject");
    });

    it("does not open the buddy's saved login, or its merge, to the peer", () => {
      const threads = host.threads.map((entry) =>
        entry.threadId === BUDDY ? { ...entry, worktreeId: WT_A, accountId: "buddy" } : entry,
      );
      expect(send({ ...start, accountId: "buddy" }, shared, { ...host, threads } as RuntimeProjection)).toBe("reject");
      expect(send({ type: "review.abortMerge", worktreeId: WT_BUDDY, branch: "feature" })).toBe("reject");
    });

    it("counts folders without a chat, and chats that carry on from a buddy's", () => {
      const write = { type: "files.write", worktreeId: WT_BUDDY, path: "a.txt", content: "x", expectedVersion: "v1" };
      const noChat = { ...host, threads: host.threads.filter((entry) => entry.threadId !== HELPER) };
      const inTerminal = {
        ...noChat,
        threads: noChat.threads.map((entry) => (entry.threadId === BUDDY ? { ...entry, worktreeId: WT_A } : entry)),
        terminals: host.terminals.map((entry) =>
          entry.terminalId === HELPER_TERM ? { ...entry, worktreeId: WT_BUDDY } : entry,
        ),
      } as RuntimeProjection;
      expect(send(write, shared, inTerminal)).toBe("reject");
      const combining = {
        ...proj,
        worktrees: host.worktrees,
        goals: [{ team: { combine: { worktreeId: WT_BUDDY } } }],
      } as unknown as RuntimeProjection;
      expect(send(write, shared, combining)).toBe("reject");
      expect(send(write, shared, { ...combining, goals: [] })).toBe("forward");
      const switched = { ...host, threads: [...host.threads, { ...chat, threadId: THREAD_NEW, continues: BUDDY }] };
      expect(
        send({ type: "thread.send", threadId: THREAD_NEW, text: "Hi" }, shared, switched as RuntimeProjection),
      ).toBe("reject");
    });

    it("stays closed when a chat takes the id of the buddy's terminal", () => {
      const threads = [{ ...chat, threadId: HELPER_TERM as unknown as ThreadId }, ...host.threads];
      const hidden = { ...host, threads } as RuntimeProjection;
      expect(send({ type: "thread.send", threadId: HELPER, text: "Hi" }, shared, hidden)).toBe("reject");
      expect(send({ type: "thread.stop", threadId: HELPER }, shared, hidden)).toBe("reject");
    });

    it("stays closed once the agent that started it is deleted, while a peer's own helper stays open", () => {
      const own = { ...chat, threadId: THREAD_NEW, startedBy: THREAD_A };
      const all = { ...host, threads: [...host.threads, own] } as RuntimeProjection;
      const message = (threadId: ThreadId, state: RuntimeProjection) =>
        send({ type: "thread.send", threadId, text: "Hi" }, shared, state);
      const noTerminal = removeSession(all, [HELPER_TERM], []);
      expect(message(HELPER, noTerminal)).toBe("reject");
      const noBuddy = removeSession(all, [], [BUDDY]);
      expect(message(HELPER, noBuddy)).toBe("reject");
      expect(message(HELPER, removeSession(noBuddy, [HELPER_TERM], []))).toBe("reject");
      expect(message(THREAD_NEW, removeSession(all, [], [THREAD_A]))).toBe("forward");
    });

    it("is recognized even when chats name each other as the one that started them", () => {
      const loop = [
        { ...chat, startedBy: THREAD_NEW },
        { ...chat, threadId: THREAD_NEW, startedBy: THREAD_A },
      ] as RuntimeProjection["threads"];
      const looped = { ...host, threads: loop };
      expect(send({ type: "thread.send", threadId: THREAD_A, text: "Hi" }, shared, looped)).toBe("forward");
    });
  });

  it("allows terminals and project.register only under trusted full control", () => {
    const grant = { mode: "full" as const };
    expect(
      checkPeerMessage(
        {
          type: "command",
          request: {
            protocolVersion: 1,
            commandId: CMD_1,
            command: {
              type: "terminal.create",
              terminalId: TERM_1,
              worktreeId: WT_A,
              cwd: "/Users/dev/alpha-app",
              shell: "/bin/zsh",
              title: "zsh",
              cols: 80,
              rows: 24,
            },
          },
        },
        grant,
        proj,
      ).kind,
    ).toBe("forward");
    expect(checkPeerMessage({ type: "terminal.attach", terminalId: TERM_1, afterSequence: 0 }, grant, proj).kind).toBe(
      "forward",
    );
  });
});

describe("moving chats", () => {
  const command = { type: "machine.move.describe", threadId: THREAD_A };
  const message = { type: "command", request: { protocolVersion: 1, commandId: CMD_1, command } };

  it("is only for peers with full access, even inside a shared project", () => {
    for (const permission of ["read", "collaborate"] as const)
      expect(
        checkPeerMessage(message, { mode: "projects", projectIds: [PROJ_A], permission }, sampleProjection()).kind,
      ).toBe("reject");
    expect(checkPeerMessage(message, { mode: "full" }, sampleProjection()).kind).toBe("forward");
    for (const type of MOVE_COMMAND_TYPES)
      expect(
        checkPeerMessage(
          { type: "command", request: { protocolVersion: 1, commandId: CMD_1, command: { type } } },
          { mode: "projects", projectIds: [PROJ_A], permission: "collaborate" },
          sampleProjection(),
        ).kind,
        type,
      ).toBe("reject");
  });

  it("does not tell a project peer about chats that arrive in, or leave, another project", () => {
    const grant = { mode: "projects" as const, projectIds: [PROJ_A], permission: "read" as const };
    const sent = (event: unknown) =>
      filterServerMessageForGrant(
        { type: "event", envelope: { event } } as unknown as Parameters<typeof filterServerMessageForGrant>[0],
        grant,
        sampleProjection(),
      );
    expect(sent({ type: "thread.move.changed", threadId: THREAD_B })).toBeUndefined();
    expect(sent({ type: "thread.move.changed", threadId: THREAD_A })).toBeDefined();
    const chat = { threads: [{ threadId: THREAD_NEW, worktreeId: WT_B }], messages: [{ text: "secret" }] };
    expect(sent({ type: "thread.imported", chat })).toBeUndefined();
  });
});
