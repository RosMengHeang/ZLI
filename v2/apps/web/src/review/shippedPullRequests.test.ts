// @vitest-environment jsdom

import { afterEach, describe, expect, it } from "vitest";

import { recordShippedPullRequest, resetShippedPullRequestsForTests } from "./shippedPullRequests.js";

const KEY = "zli.chats.shippedPullRequests";
const MERGED = {
  number: 205,
  url: "https://github.com/acme/app/pull/205",
  state: "MERGED" as const,
  isDraft: false,
  title: "Fix sign in",
  body: "A long description",
};

describe("shippedPullRequests", () => {
  afterEach(() => resetShippedPullRequestsForTests());

  it("saves a merged pull request by chat, without its body", () => {
    recordShippedPullRequest("chat-1", MERGED);
    const saved = JSON.parse(window.localStorage.getItem(KEY) ?? "{}");
    expect(saved["chat-1"]).toEqual({
      number: 205,
      url: MERGED.url,
      state: "MERGED",
      isDraft: false,
      title: "Fix sign in",
    });
  });

  it("ignores an open pull request", () => {
    recordShippedPullRequest("chat-1", { ...MERGED, state: "OPEN" });
    expect(window.localStorage.getItem(KEY)).toBeNull();
  });
});
