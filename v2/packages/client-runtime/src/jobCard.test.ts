import type { TaskProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { jobCard } from "./jobCard.js";

const now = new Date("2026-12-29T12:00:00");
const at = now.toISOString();
const task = (extra: object) =>
  ({ status: "working", questions: [], revisions: [], ...extra }) as unknown as TaskProjection;
const result = (extra: object) =>
  task({ status: "ready", result: { summary: "Fixed.", files: 0, screenshots: [], overlaps: [], ...extra } });
const tries = (count: number) => Array.from({ length: count }, () => ({ note: "Go on.", at }));

describe("jobCard", () => {
  it("says where an open job is", () => {
    expect(jobCard(task({ status: "queued" }), now)).toEqual({
      state: "waiting",
      label: "Waiting",
      canContinue: false,
    });
    expect(jobCard(task({ status: "preparing" }), now)).toMatchObject({ state: "working", label: "Starting" });
    expect(jobCard(task({}), now)).toEqual({ state: "working", label: "Working", canContinue: false });
    expect(jobCard(task({ tries: tries(2) }), now)).toMatchObject({ label: "Working", detail: "Try 3 of 8" });
  });

  it("says until when a job waits for a usage limit", () => {
    const today = jobCard(task({ waitsUntil: new Date("2026-12-29T14:30:00").toISOString() }), now);
    expect(today).toMatchObject({ state: "waiting", label: "Waits for the usage limit" });
    expect(today.detail).toMatch(/^Until .*30/u);
    // Past midnight but still soon, so the time is enough.
    const night = new Date("2026-12-29T23:00:00");
    const soon = jobCard(task({ waitsUntil: new Date("2026-12-30T00:30:00").toISOString() }), night);
    expect(soon.detail).toMatch(/^Until .*30/u);
    expect(jobCard(task({ waitsUntil: new Date("2026-12-31T14:30:00").toISOString() }), now).detail).toMatch(
      /^Until Thu.*30/u,
    );
  });

  it("says what proves a finished job", () => {
    const detail = (extra: object) => jobCard(result(extra), now).detail;
    const ran = [
      { command: "pnpm lint", passed: false },
      { command: "pnpm test", passed: true },
    ];
    expect(jobCard(result({ proof: "checked", ran }), now)).toMatchObject({ state: "done", label: "Done" });
    expect(detail({ proof: "checked", ran })).toBe("Checked: pnpm test passed");
    expect(detail({ proof: "checked" })).toBe("Checked");
    expect(detail({ proof: "shown", files: 1 })).toBe("Shown: 1 file");
    expect(detail({ proof: "shown", files: 3 })).toBe("Shown: 3 files");
    expect(detail({ proof: "shown", screenshots: ["a.png", "b.png"] })).toBe("Shown: 2 screenshots");
    expect(detail({ proof: "shown" })).toBe("Shown: a link");
    expect(detail({ proof: "unchecked" })).toBe("Finished, not checked");
    const failed = [{ command: "pnpm test", passed: false }];
    expect(detail({ proof: "unchecked", ran: failed })).toBe("Finished, but pnpm test fails");
    // Finished before ZLI kept proof, so there is nothing to say about it.
    expect(detail({})).toBeUndefined();
  });

  it("offers to keep going only when ZLI itself stopped the job", () => {
    const needs = (kind: string) =>
      jobCard(task({ status: "needs_you", needs: { kind, text: "Why it stopped" } }), now);
    expect(needs("stuck")).toEqual({
      state: "needs",
      label: "Needs you",
      detail: "Why it stopped",
      canContinue: true,
    });
    expect(needs("budget").canContinue).toBe(true);
    for (const kind of ["question", "approval", "takeover", "handoff_limit"])
      expect(needs(kind).canContinue).toBe(false);
  });

  it("names how a job ended without a result", () => {
    expect(jobCard(task({ status: "failed" }), now)).toMatchObject({ state: "ended", label: "Failed" });
    expect(jobCard(task({ status: "stopped" }), now)).toMatchObject({ state: "ended", label: "Stopped" });
    expect(jobCard(task({ status: "cancelled" }), now)).toMatchObject({ state: "ended", label: "Dropped" });
  });
});
