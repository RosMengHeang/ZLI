// @vitest-environment jsdom

import {
  CommandId,
  EnvironmentId,
  ProjectId,
  type RuntimeProjection,
  SessionId,
  ThreadId,
  type ThreadProjection,
  WorktreeId,
} from "@zli-v2/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import type { ZliBridge } from "../runtime/bridge.js";
import type { ChatPlace } from "../sessions/launch.js";
import { AppShell } from "./AppShell.js";

type Tile = {
  onStart(mode: "chat" | "terminal"): Promise<string | undefined>;
  onMoveChat?(place: ChatPlace): Promise<string | undefined>;
  onSwitchBranch?(place: ChatPlace): Promise<string | undefined>;
};
const tiles = vi.hoisted(() => ({ first: undefined as unknown }));
// The chat itself is not under test, only what the shell does when it asks.
vi.mock("../sessions/AgentTile.js", () => ({
  AgentTile: (props: unknown) => {
    tiles.first ??= props;
    return null;
  },
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const projectId = ProjectId.parse("00000000-0000-4000-8000-000000000010");
const here = WorktreeId.parse("00000000-0000-4000-8000-000000000011");
const there = WorktreeId.parse("00000000-0000-4000-8000-000000000012");
const roots: Root[] = [];

async function close() {
  await act(async () => {
    for (const root of roots.splice(0)) root.unmount();
  });
  document.body.replaceChildren();
  window.localStorage.clear();
  tiles.first = undefined;
}

afterEach(close);

async function open(provider: ThreadProjection["provider"]) {
  const projection: RuntimeProjection = {
    environment: {
      environmentId: EnvironmentId.parse("00000000-0000-4000-8000-000000000001"),
      label: "Local",
      protocolVersion: 1,
      capabilities: { worktrees: true, terminals: true, browser: true, eventReplay: true },
    },
    projects: [{ projectId, path: "/repo", name: "repo", agentsTrusted: true }],
    worktrees: [
      { worktreeId: here, projectId, path: "/repo", branch: "main", status: "ready" },
      { worktreeId: there, projectId, path: "/other", branch: "other", status: "ready" },
    ],
    threads: [
      {
        threadId: ThreadId.parse("00000000-0000-4000-8000-000000000101"),
        sessionId: SessionId.parse("00000000-0000-4000-8000-000000000201"),
        worktreeId: here,
        provider,
        status: "stopped",
        capabilities: { permissionSwitch: "in-session" },
      },
    ],
    terminals: [],
    browserTabs: [],
    attention: [],
    lastSequence: 1,
    providers: [{ provider: "cursor-agent", displayName: "Grok Build", status: "found", path: "SDK", bundled: true }],
  };
  const sent: Record<string, unknown>[] = [];
  const bridge = {
    runtime: {
      dispatch: async (request: unknown) => {
        sent.push((request as { command: Record<string, unknown> }).command);
        return { commandId: CommandId.parse("00000000-0000-4000-8000-000000000099"), accepted: true as const };
      },
      getProjection: async () => projection,
      onProjection: () => () => undefined,
      attachTerminal: async () => ({ accepted: true }),
      onTerminal: () => () => undefined,
    },
    browser: { onReveal: () => () => undefined, hide: async () => undefined, setBounds: async () => undefined },
    dialog: { openProject: async () => undefined },
    menu: { trigger: async () => undefined },
    app: { getVersion: async () => "0.0.0", quit: async () => undefined },
  } as unknown as ZliBridge;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => root.render(<AppShell bridge={bridge} />));
  await vi.waitFor(() => expect(tiles.first).toBeDefined());
  return { tile: tiles.first as Tile, sent };
}

const started = (sent: Record<string, unknown>[]) => sent.filter((command) => command.type === "thread.start");
const place: ChatPlace = { kind: "worktree", worktreeId: there };

it("never restarts, reopens, or moves a Grok Build chat saved without a level as Full access", async () => {
  const restarted = await open("cursor-agent");
  await act(async () => void (await restarted.tile.onStart("chat")));
  expect(started(restarted.sent)).toMatchObject([{ provider: "cursor-agent", permissionMode: "supervised" }]);

  await close();
  const moved = await open("cursor-agent");
  await act(async () => void (await moved.tile.onSwitchBranch?.(place)));
  expect(started(moved.sent)).toMatchObject([{ worktreeId: there, permissionMode: "supervised" }]);

  await close();
  const reopened = await open("cursor-agent");
  await act(async () => void (await reopened.tile.onMoveChat?.(place)));
  const saved = Object.values({ ...window.localStorage }).join("\n");
  expect(saved).toContain('"permissionMode":"supervised"');
  expect(saved).not.toContain('"permissionMode":"full-access"');

  // Every other agent keeps the level it always ran such a chat with.
  await close();
  const other = await open("claude-code");
  await act(async () => void (await other.tile.onStart("chat")));
  expect(started(other.sent)).toMatchObject([{ provider: "claude-code", permissionMode: "full-access" }]);
});
