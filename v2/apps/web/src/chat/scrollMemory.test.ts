// @vitest-environment jsdom

import { afterEach, describe, expect, it } from "vitest";

import { flushScroll, readScroll, rememberScroll, resetScrollForTests } from "./scrollMemory.js";

afterEach(() => {
  resetScrollForTests();
  localStorage.clear();
});

describe("scrollMemory", () => {
  it("keeps where the person stopped reading across a restart, and forgets it once they reach the end", () => {
    rememberScroll("chat-1", 820.4);
    rememberScroll("chat-2", 0);
    flushScroll();
    resetScrollForTests();
    expect(readScroll("chat-1")).toBe(820);
    expect(readScroll("chat-2")).toBeUndefined();

    rememberScroll("chat-1", undefined);
    flushScroll();
    resetScrollForTests();
    expect(readScroll("chat-1")).toBeUndefined();
  });
});
