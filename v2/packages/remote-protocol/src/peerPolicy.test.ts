import {
  CommandId,
  EnvironmentId,
  MOVE_COMMAND_TYPES,
  ProjectId,
  RuntimeProjection,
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

    expect(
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
            },
          },
        },
        grant,
        proj,
      ).kind,
    ).toBe("forward");

    // Full-access agent mode blocked under project grant
    expect(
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
              permissionMode: "full-access",
            },
          },
        },
        grant,
        proj,
      ),
    ).toMatchObject({ kind: "reject", commandId: CMD_2 });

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
