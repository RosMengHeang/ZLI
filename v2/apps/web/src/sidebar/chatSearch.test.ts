import { describe, expect, it } from "vitest";

import { newestMatches } from "./chatSearch.js";

function message(messageId: string, threadId: string, text: string, role = "assistant") {
  return { messageId, threadId, role, text };
}

describe("newestMatches", () => {
  it("finds the newest message per thread that says the words, ignoring case", () => {
    const messages = [
      message("1", "a", "We fixed the Login bug yesterday"),
      message("2", "a", "the login page now loads"),
      message("3", "b", "Nothing about it here"),
    ];
    const found = newestMatches(messages, "LOGIN");
    expect([...found.keys()]).toEqual(["a"]);
    const match = found.get("a");
    expect(match?.messageId).toBe("2");
    expect(match?.snippet.slice(match.start, match.start + match.length)).toBe("login");
  });

  it("puts the match on one line with context and marks cut text", () => {
    const text = `${"word ".repeat(20)}needle\n\n  after ${"tail ".repeat(40)}`;
    const match = newestMatches([message("1", "a", text)], "needle").get("a");
    expect(match?.snippet.startsWith("…")).toBe(true);
    expect(match?.snippet.endsWith("…")).toBe(true);
    expect(match?.snippet).not.toMatch(/\n/u);
    expect(match?.snippet.slice(match.start, match.start + match.length)).toBe("needle");
  });

  it("skips one-letter searches and messages that are not from a person or an agent", () => {
    expect(newestMatches([message("1", "a", "abc")], "a").size).toBe(0);
    expect(newestMatches([message("1", "a", "a system note", "system")], "system").size).toBe(0);
  });
});

describe("snippet start", () => {
  it("starts at a whole word close before the match", () => {
    const text = "The status shows no changes and git fsck found no problems.";
    const match = newestMatches([message("9", "z", text)], "fsck").get("z");
    expect(match?.snippet.startsWith("…and git fsck")).toBe(true);
  });
});
