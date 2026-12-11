import { describe, expect, it } from "vitest";
import { parseSettledChoices, settledChoice, withArchivedChats, withSettledChoice } from "./sidebarLayout.js";

describe("settle choices", () => {
  it("hold while the chat's pull request stays the one they were made against", () => {
    const choices = withSettledChoice(parseSettledChoices(null), "chat", false, "205:MERGED");
    expect(settledChoice(choices, "chat", "205:MERGED")).toBe(false);
    // The chat shipped another pull request: the automatic rule decides again.
    expect(settledChoice(choices, "chat", "250:MERGED")).toBeUndefined();
  });

  it("keep a choice from before keys existed, whatever the pull request", () => {
    const choices = parseSettledChoices(JSON.stringify({ settled: ["old"], unsettled: [] }));
    expect(settledChoice(choices, "old", "205:MERGED")).toBe(true);
  });

  it("survive a round trip through storage", () => {
    const choices = withSettledChoice(parseSettledChoices(null), "chat", true, "none");
    const again = parseSettledChoices(JSON.stringify(choices));
    expect(settledChoice(again, "chat", "none")).toBe(true);
    expect(again.keys).toEqual({ chat: "none" });
  });

  it("move archived chats into Settled unless the person chose otherwise", () => {
    const choices = withSettledChoice(parseSettledChoices(null), "kept", false, "none");
    const moved = withArchivedChats(choices, JSON.stringify(["kept", "archived"]));
    expect(moved.settled).toEqual(["archived"]);
    expect(moved.unsettled).toEqual(["kept"]);
  });
});
