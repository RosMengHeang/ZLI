import type { PullRequestInfo } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";
import { chatPullRequest, settleKey } from "./chatPullRequest.js";

const pr = (
  number: number,
  state: PullRequestInfo["state"],
  times: Partial<PullRequestInfo> = {},
): PullRequestInfo => ({
  number,
  url: `https://github.com/acme/repo/pull/${number}`,
  state,
  isDraft: false,
  ...times,
});

describe("chatPullRequest", () => {
  const chat = { createdAt: "2026-12-10T09:00:00Z", updatedAt: "2026-12-10T11:00:00Z" };

  it("is the folder's pull request for a chat that worked on it", () => {
    const merged = pr(205, "MERGED", { createdAt: "2026-12-10T10:00:00Z", closedAt: "2026-12-10T12:00:00Z" });
    expect(chatPullRequest(chat, merged, undefined)).toBe(merged);
  });

  it("is not a pull request that merged before the chat started", () => {
    const merged = pr(205, "MERGED", { createdAt: "2026-12-09T10:00:00Z", closedAt: "2026-12-09T12:00:00Z" });
    expect(chatPullRequest(chat, merged, undefined)).toBeUndefined();
  });

  it("is not an old closed pull request on a reused branch name", () => {
    const closed = pr(12, "CLOSED", { createdAt: "2026-01-01T00:00:00Z", closedAt: "2026-01-02T00:00:00Z" });
    expect(chatPullRequest(chat, closed, undefined)).toBeUndefined();
  });

  it("keeps the chat's shipped pull request while another chat's newer one runs in the folder", () => {
    const shipped = pr(205, "MERGED");
    const other = pr(250, "OPEN", { createdAt: "2026-12-10T15:00:00Z" });
    expect(chatPullRequest(chat, other, shipped)).toBe(shipped);
    const otherMerged = pr(250, "MERGED", { createdAt: "2026-12-10T15:00:00Z", closedAt: "2026-12-10T16:00:00Z" });
    expect(chatPullRequest(chat, otherMerged, shipped)).toBe(shipped);
  });

  it("takes the newer pull request once the chat worked after it opened", () => {
    const shipped = pr(205, "MERGED");
    const next = pr(250, "OPEN", { createdAt: "2026-12-10T10:30:00Z" });
    expect(chatPullRequest(chat, next, shipped)).toBe(next);
  });

  it("falls back to the shipped pull request when the folder has none", () => {
    const shipped = pr(205, "MERGED");
    expect(chatPullRequest(chat, undefined, shipped)).toBe(shipped);
  });

  it("trusts the folder's pull request when the forge gives no times", () => {
    const merged = pr(205, "MERGED");
    expect(chatPullRequest(chat, merged, undefined)).toBe(merged);
    expect(chatPullRequest(chat, pr(250, "OPEN"), pr(205, "MERGED"))?.number).toBe(250);
  });
});

describe("chatPullRequest with the pull requests the chat linked", () => {
  const chat = { createdAt: "2026-12-11T15:04:41Z", updatedAt: "2026-12-11T18:04:26Z" };
  const first = pr(242, "MERGED", { createdAt: "2026-12-11T17:51:31Z", closedAt: "2026-12-11T18:03:47Z" });
  const second = pr(243, "MERGED", { createdAt: "2026-12-11T17:52:12Z", closedAt: "2026-12-11T18:03:59Z" });

  it("is the last one merged once the folder is back on a branch without one", () => {
    expect(chatPullRequest(chat, undefined, undefined, [second, first])?.number).toBe(243);
  });

  it("stays open while any of them is still open", () => {
    const open = pr(243, "OPEN", { createdAt: "2026-12-11T17:52:12Z" });
    expect(chatPullRequest(chat, undefined, undefined, [open, first])?.state).toBe("OPEN");
    expect(chatPullRequest(chat, undefined, pr(205, "MERGED"), [open])?.state).toBe("OPEN");
  });

  it("leaves out one opened before the chat started, as when it links someone else's", () => {
    const older = pr(100, "MERGED", { createdAt: "2026-12-01T00:00:00Z", closedAt: "2026-12-11T16:00:00Z" });
    expect(chatPullRequest(chat, undefined, undefined, [older])).toBeUndefined();
  });

  it("keeps them over another chat's newer pull request in the same folder", () => {
    const other = pr(250, "OPEN", { createdAt: "2026-12-11T19:00:00Z" });
    expect(chatPullRequest(chat, other, undefined, [second, first])?.number).toBe(243);
  });
});

describe("settleKey", () => {
  it("names a merged or closed pull request, and nothing else", () => {
    expect(settleKey(pr(205, "MERGED"))).toBe("205:MERGED");
    expect(settleKey(pr(9, "CLOSED"))).toBe("9:CLOSED");
    expect(settleKey(pr(250, "OPEN"))).toBe("none");
    expect(settleKey(undefined)).toBe("none");
  });
});
