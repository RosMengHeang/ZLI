// @vitest-environment jsdom

import {
  CommandId,
  EnvironmentId,
  ProjectId,
  type RpcResponse,
  type RuntimeProjection,
  WorktreeId,
} from "@zli-v2/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

import type { ZliBridge } from "../runtime/bridge.js";
import { RuntimeProvider } from "../runtime/RuntimeProvider.js";
import { FileIndexProvider, useFileIndex, useFileIndexContext } from "./FileIndex.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const worktreeId = WorktreeId.parse("00000000-0000-4000-8000-000000000011");
const projectId = ProjectId.parse("00000000-0000-4000-8000-000000000010");

const projection: RuntimeProjection = {
  environment: {
    environmentId: EnvironmentId.parse("00000000-0000-4000-8000-000000000001"),
    label: "Local",
    protocolVersion: 1,
    capabilities: {},
  },
  projects: [{ projectId, path: "C:/repo", name: "repo" }],
  worktrees: [{ worktreeId, projectId, path: "C:/repo", branch: "main", status: "ready" }],
  threads: [],
  terminals: [],
  browserTabs: [],
  attention: [],
  lastSequence: 1,
};

type Listing = { files: { path: string; status?: string }[]; truncated: boolean };

describe("FileIndexProvider", () => {
  it("loads again after a save when a list started before the save is still running", async () => {
    const lists: Array<(listing: Listing) => void> = [];
    const bridge = {
      runtime: {
        getProjection: async () => projection,
        onProjection: () => () => undefined,
        dispatch: (request: { command: { type: string } }) =>
          new Promise<RpcResponse>((resolve) => {
            if (request.command.type !== "files.list") throw new Error(`Unexpected ${request.command.type}`);
            lists.push((result) =>
              resolve({ commandId: CommandId.parse("00000000-0000-4000-8000-000000000099"), accepted: true, result }),
            );
          }),
      },
    } as unknown as ZliBridge;
    let context: ReturnType<typeof useFileIndexContext>;
    function Probe() {
      context = useFileIndexContext();
      return null;
    }
    const root = createRoot(document.createElement("div"));
    await act(async () => {
      root.render(
        <RuntimeProvider bridge={bridge}>
          <FileIndexProvider onOpenFile={() => undefined}>
            <Probe />
          </FileIndexProvider>
        </RuntimeProvider>,
      );
    });
    await vi.waitFor(() => expect(context?.rootsKey).toContain(worktreeId));

    const background = context?.refresh(worktreeId, 15_000);
    const afterSave = context?.refresh(worktreeId, 0);
    const alsoAfterSave = context?.refresh(worktreeId, 0);
    expect(alsoAfterSave).toBe(afterSave);
    expect(lists).toHaveLength(1);

    await act(async () => {
      lists[0]?.({ files: [{ path: "README.md" }], truncated: false });
      await background;
    });
    await vi.waitFor(() => expect(lists).toHaveLength(2));
    await act(async () => {
      lists[1]?.({ files: [{ path: "README.md", status: "modified" }], truncated: false });
    });
    const index = await afterSave;
    expect(index?.entries).toEqual([{ path: "README.md", status: "modified" }]);
    expect(context?.indexes.get(worktreeId)?.entries[0]?.status).toBe("modified");
    expect(lists).toHaveLength(2);
    await act(async () => root.unmount());
  });

  it("drops the list of a worktree that left the projection, keeps the others, and loads it again on return", async () => {
    const otherId = WorktreeId.parse("00000000-0000-4000-8000-000000000012");
    const other = { worktreeId: otherId, projectId, path: "C:/other", branch: "other", status: "ready" as const };
    const both: RuntimeProjection = { ...projection, worktrees: [...projection.worktrees, other], lastSequence: 2 };
    const lists: Array<{ worktreeId: string; resolve(listing: Listing): void }> = [];
    let publish: ((next: RuntimeProjection) => void) | undefined;
    const bridge = {
      runtime: {
        getProjection: async () => both,
        onProjection: (listener: (next: RuntimeProjection) => void) => {
          publish = listener;
          return () => undefined;
        },
        dispatch: (request: { command: { type: string; worktreeId: string } }) =>
          new Promise<RpcResponse>((resolve) => {
            if (request.command.type !== "files.list") throw new Error(`Unexpected ${request.command.type}`);
            lists.push({
              worktreeId: request.command.worktreeId,
              resolve: (result) =>
                resolve({ commandId: CommandId.parse("00000000-0000-4000-8000-000000000099"), accepted: true, result }),
            });
          }),
      },
    } as unknown as ZliBridge;
    let context: ReturnType<typeof useFileIndexContext>;
    function Probe() {
      context = useFileIndexContext();
      return null;
    }
    const root = createRoot(document.createElement("div"));
    await act(async () => {
      root.render(
        <RuntimeProvider bridge={bridge}>
          <FileIndexProvider onOpenFile={() => undefined}>
            <Probe />
          </FileIndexProvider>
        </RuntimeProvider>,
      );
    });
    await vi.waitFor(() => expect(context?.rootsKey).toContain(otherId));

    const first = context?.refresh(worktreeId);
    const second = context?.refresh(otherId);
    await act(async () => {
      for (const list of lists) list.resolve({ files: [{ path: `${list.worktreeId}.md` }], truncated: false });
      await Promise.all([first, second]);
    });
    expect([...(context?.indexes.keys() ?? [])].sort()).toEqual([worktreeId, otherId].sort());
    const kept = context?.indexes.get(worktreeId);
    const session = context?.session(otherId);

    // A list still loading when its worktree goes away does not come back once it finishes.
    const late = context?.refresh(otherId);
    expect(lists).toHaveLength(3);
    await act(async () => publish?.({ ...projection, lastSequence: 3 }));
    await vi.waitFor(() => expect(context?.indexes.has(otherId)).toBe(false));
    await act(async () => {
      lists[2]?.resolve({ files: [{ path: "late.md" }], truncated: false });
      await late;
    });
    expect(context?.indexes.has(otherId)).toBe(false);
    expect(context?.indexes.get(worktreeId)).toBe(kept);
    expect(context?.session(otherId)).toBe(session);

    await act(async () => publish?.({ ...both, lastSequence: 4 }));
    await vi.waitFor(() => expect(context?.rootsKey).toContain(otherId));
    const again = context?.refresh(otherId);
    expect(lists).toHaveLength(4);
    await act(async () => {
      lists[3]?.resolve({ files: [{ path: "back.md" }], truncated: false });
      await again;
    });
    expect(context?.indexes.get(otherId)?.entries).toEqual([{ path: "back.md" }]);
    expect(context?.indexes.get(worktreeId)).toBe(kept);
    await act(async () => root.unmount());
  });

  it("keeps the lists on screen and only a few others, so visiting many chats does not hold every folder's list", async () => {
    const ids = Array.from({ length: 8 }, (_, at) => WorktreeId.parse(`00000000-0000-4000-8000-0000000001${at}0`));
    const many: RuntimeProjection = {
      ...projection,
      worktrees: ids.map((id) => ({ worktreeId: id, projectId, path: `C:/${id}`, branch: id, status: "ready" })),
    };
    const bridge = {
      runtime: {
        getProjection: async () => many,
        onProjection: () => () => undefined,
        dispatch: async () => ({
          commandId: CommandId.parse("00000000-0000-4000-8000-000000000099"),
          accepted: true,
          result: { files: [{ path: "README.md" }], truncated: false },
        }),
      },
    } as unknown as ZliBridge;
    let context: ReturnType<typeof useFileIndexContext>;
    function Probe() {
      context = useFileIndexContext();
      useFileIndex(ids[0]);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    await act(async () => {
      root.render(
        <RuntimeProvider bridge={bridge}>
          <FileIndexProvider onOpenFile={() => undefined}>
            <Probe />
          </FileIndexProvider>
        </RuntimeProvider>,
      );
    });
    await vi.waitFor(() => expect(context?.indexes.has(ids[0] ?? "")).toBe(true));
    for (const id of ids.slice(1)) {
      await act(async () => {
        await context?.refresh(id);
      });
      expect(context?.indexes.has(id)).toBe(true);
    }
    expect(context?.indexes.has(ids[0] ?? "")).toBe(true);
    expect(context?.indexes.size).toBeLessThanOrEqual(5);
    await act(async () => root.unmount());
  });

  it("asks only for a changed list, and keeps the one it has when nothing changed", async () => {
    const asked: (string | undefined)[] = [];
    const replies: Record<string, unknown>[] = [
      { files: [{ path: "a.ts", status: "modified", additions: 1, deletions: 0 }], truncated: false, version: "v1" },
      { files: [], truncated: false, version: "v1", unchanged: true },
      { files: [{ path: "a.ts", status: "modified", additions: 2, deletions: 0 }], truncated: false, version: "v2" },
      // A host from before versions sends the whole list every time.
      { files: [{ path: "a.ts" }], truncated: false },
      { files: [{ path: "a.ts" }], truncated: false },
    ];
    const bridge = {
      runtime: {
        getProjection: async () => projection,
        onProjection: () => () => undefined,
        dispatch: async (request: { command: { known?: string } }) => {
          asked.push(request.command.known);
          return {
            commandId: CommandId.parse("00000000-0000-4000-8000-000000000099"),
            accepted: true,
            result: replies.shift(),
          };
        },
      },
    } as unknown as ZliBridge;
    let context: ReturnType<typeof useFileIndexContext>;
    function Probe() {
      context = useFileIndexContext();
      return null;
    }
    const root = createRoot(document.createElement("div"));
    await act(async () => {
      root.render(
        <RuntimeProvider bridge={bridge}>
          <FileIndexProvider onOpenFile={() => undefined}>
            <Probe />
          </FileIndexProvider>
        </RuntimeProvider>,
      );
    });
    await vi.waitFor(() => expect(context?.rootsKey).toContain(worktreeId));
    const load = async () => {
      await act(async () => {
        await context?.refresh(worktreeId, 0);
      });
      return context?.indexes.get(worktreeId);
    };
    const first = await load();
    expect(await load()).toBe(first);
    expect(first?.paths.has("a.ts")).toBe(true);
    expect((await load())?.entries[0]?.additions).toBe(2);
    const plain = await load();
    expect(plain?.entries).toEqual([{ path: "a.ts" }]);
    expect(await load()).toBe(plain);
    expect(asked).toEqual([undefined, "v1", "v1", "v2", undefined]);
    await act(async () => root.unmount());
  });
});
