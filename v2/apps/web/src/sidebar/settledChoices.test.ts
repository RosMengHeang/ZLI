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

  it("end when the person writes after settling", () => {
    const choices = withSettledChoice(parseSettledChoices(null), "chat", true, "none", "2026-01-02T00:00:00.000Z");
    expect(settledChoice(choices, "chat", "none", "2026-01-01T00:00:00.000Z")).toBe(true);
    expect(settledChoice(choices, "chat", "none", "2026-01-03T00:00:00.000Z")).toBeUndefined();
    // Settled before ZLI kept times: only messages since then count.
    const old = { settled: ["old"], unsettled: [], since: "2026-01-02T00:00:00.000Z" };
    expect(settledChoice(old, "old", "none", "2026-01-01T00:00:00.000Z")).toBe(true);
    expect(settledChoice(old, "old", "none", "2026-01-03T00:00:00.000Z")).toBeUndefined();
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
