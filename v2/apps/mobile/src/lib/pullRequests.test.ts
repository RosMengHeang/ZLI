import { describe, expect, it } from "vitest";

import {
  checksLine,
  checksSummary,
  pullRequestPoints,
  pullRequestState,
  sortedChecks,
  timeAgo,
} from "./pullRequests.js";

const base = { number: 7, url: "https://github.com/sam/app/pull/7", state: "OPEN" as const, isDraft: false };

describe("pull request views", () => {
  it("names the state the way the desktop does", () => {
    expect(pullRequestState({ ...base, state: "MERGED" }).label).toBe("Merged");
    expect(pullRequestState({ ...base, isDraft: true }).label).toBe("Draft");
    expect(pullRequestState({ ...base, checks: [{ name: "test", state: "failed" }] }).tone).toBe("red");
    expect(pullRequestState({ ...base, reviewDecision: "APPROVED" }).label).toBe("Approved");
  });

  it("sums up checks", () => {
    const checks = checksSummary({
      checks: [
        { name: "lint", state: "passed" },
        { name: "test", state: "pending" },
      ],
    });
    expect(checksLine(checks)).toBe("1 of 2 checks running");
    expect(checksSummary({})).toBeUndefined();
  });

  it("says what an open pull request waits for, most pressing first", () => {
    const texts = (more: Partial<Parameters<typeof pullRequestPoints>[0]>) =>
      pullRequestPoints({ ...base, ...more }).map((point) => point.text);
    const passed = { name: "lint", state: "passed" as const };
    const failed = { name: "test", state: "failed" as const };
    const pending = { name: "e2e", state: "pending" as const };
    expect(texts({ checks: [passed, pending, failed], reviewDecision: "CHANGES_REQUESTED" })).toEqual([
      "1 check failed",
      "Changes requested",
      "1 check running",
    ]);
    expect(texts({ checks: [failed, failed], isDraft: true })).toEqual(["2 checks failed", "Draft"]);
    expect(texts({ checks: [passed], reviewDecision: "APPROVED" })).toEqual(["Approved", "Checks passed"]);
    expect(texts({ state: "MERGED", checks: [failed] })).toEqual([]);
    expect(texts({})).toEqual([]);
  });

  it("puts failed checks first, then running ones", () => {
    const sorted = sortedChecks([
      { name: "a", state: "passed" },
      { name: "b", state: "failed" },
      { name: "c", state: "pending" },
      { name: "d", state: "failed" },
    ]);
    expect(sorted.map((check) => check.name)).toEqual(["b", "d", "c", "a"]);
  });

  it("says how long ago", () => {
    const now = Date.parse("2026-12-01T12:00:00Z");
    expect(timeAgo("2026-12-01T11:59:40Z", now)).toBe("just now");
    expect(timeAgo("2026-12-01T11:15:00Z", now)).toBe("45 min ago");
    expect(timeAgo("2026-11-30T12:00:00Z", now)).toBe("1 d ago");
    expect(timeAgo(undefined, now)).toBeUndefined();
    expect(timeAgo("nonsense", now)).toBeUndefined();
  });
});
