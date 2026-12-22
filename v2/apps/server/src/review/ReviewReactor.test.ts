import { type ReviewProjection, type RuntimeEventEnvelope, WorktreeId } from "@zli-v2/contracts";
import { describe, expect, it, vi } from "vitest";

import type { Engine } from "../orchestration/Engine.js";
import { ReviewReactor } from "./ReviewReactor.js";
import type { ReviewService } from "./ReviewService.js";

const WORKTREE_ID = WorktreeId.parse("00000000-0000-4000-8000-000000000001");

describe("ReviewReactor", () => {
  it("runs one refresh for requests that pile up behind a running one, for the base asked for last", async () => {
    let notify: (envelope: RuntimeEventEnvelope) => void = () => undefined;
    const updates: unknown[] = [];
    const bases: string[] = [];
    const opened: string[] = [];
    const updatedAt = "2026-12-22T00:00:00.000Z";
    const engine = {
      subscribe: (listener: typeof notify) => {
        notify = listener;
        return () => undefined;
      },
      projection: async () => ({
        projects: [{ projectId: "project", path: "/repo" }],
        worktrees: [{ worktreeId: WORKTREE_ID, projectId: "project", path: "/repo", branch: "main" }],
        threads: [{ threadId: "thread", worktreeId: WORKTREE_ID }],
        // What the review still says until a newer one is read.
        reviews: [{ worktreeId: WORKTREE_ID, baseRef: "HEAD" }],
      }),
      dispatchPromise: async (request: unknown) => updates.push(request),
    } as unknown as Engine;
    const release: (() => void)[] = [];
    const refresh = async ({ baseRef }: { baseRef: string }): Promise<ReviewProjection> => {
      bases.push(baseRef);
      await new Promise<void>((resolve) => release.push(resolve));
      return {
        worktreeId: WORKTREE_ID,
        baseRef,
        branch: "main",
        state: "clean",
        files: [],
        conflictFiles: [],
        updatedAt,
      };
    };
    const diff = async ({ baseRef }: { baseRef: string }) => {
      opened.push(baseRef);
      return {
        worktreeId: WORKTREE_ID,
        baseRef,
        branch: "main",
        state: "clean",
        files: [],
        conflictFiles: [],
        updatedAt,
      };
    };
    const recovered: string[] = [];
    const recover = async (path: string) => {
      recovered.push(path);
    };
    const reactor = new ReviewReactor(engine, { refresh, diff, recover } as unknown as ReviewService);
    // Edits a merge was holding when ZLI last closed go back before anything else.
    await vi.waitFor(() => expect(recovered).toEqual(["/repo"]));
    const ask = (baseRef: string) =>
      notify({
        event: { type: "review.refresh.requested", worktreeId: WORKTREE_ID, baseRef },
      } as RuntimeEventEnvelope);
    const finishTurn = () =>
      notify({
        event: { type: "thread.status.changed", threadId: "thread", status: "idle", turnId: "turn" },
      } as unknown as RuntimeEventEnvelope);
    const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

    for (const baseRef of ["HEAD", "HEAD", "dev", "main"]) ask(baseRef);
    finishTurn();
    notify({
      event: { type: "review.diff.requested", worktreeId: WORKTREE_ID, path: "a.ts" },
    } as unknown as RuntimeEventEnvelope);
    await settle();
    expect(opened).toEqual(["main"]);
    expect(release).toHaveLength(1);
    release[0]?.();
    await settle();
    // The other four share one that started after they asked.
    expect(release).toHaveLength(2);
    release[1]?.();
    await reactor.waitForIdle();
    expect(updates).toHaveLength(3);
    expect(bases).toEqual(["HEAD", "main"]);

    ask("HEAD");
    await settle();
    expect(release).toHaveLength(3);
    release[2]?.();
    await reactor.waitForIdle();
    reactor.stop();
  });
});
