import { describe, expect, it } from "vitest";

import { parseAppSettings } from "./appSettings.js";
import {
  CHAT_DETAILS,
  type ChatPart,
  chatLines,
  DEFAULT_SIDEBAR_CUSTOM,
  hiddenItems,
  moveItem,
  parseSidebarCustom,
  raiseLine,
  SIDEBAR_TOOLS,
  type SidebarCustom,
  type SidebarToolId,
  togglePart,
  toggleTool,
  toolbarLines,
  toolLook,
  withBox,
  withChat,
  withLong,
  withToolbar,
} from "./sidebarCustom.js";

const toolbar = toolbarLines(DEFAULT_SIDEBAR_CUSTOM);
const chat = chatLines(DEFAULT_SIDEBAR_CUSTOM, "activity");

describe("saved sidebar setup", () => {
  it("keeps the original sidebar for settings saved before it could be customized", () => {
    const old = parseAppSettings(JSON.stringify({ sidebarView: "projects", sidebarLook: { density: "compact" } }));
    expect(old.sidebarCustom).toEqual(DEFAULT_SIDEBAR_CUSTOM);
    expect(old.sidebarView).toBe("projects");
    expect(old.sidebarLook.density).toBe("compact");
    expect(toolbar).toEqual([["search", "new", "add"], ["buddies"], ["prs"]]);
  });

  it("drops unknown and repeated pieces and empty lines, and never loses the title", () => {
    expect(
      parseSidebarCustom({
        toolbar: [["prs", "nope"], [], 3, ["prs", "new"]],
        chat: [["agent", "time", "time", "bogus"], ["title"], ["time", "branch"]],
      }),
    ).toEqual({ toolbar: [["prs"], ["new"]], chat: [["title"], ["agent", "time"], ["branch"]] });
    expect(parseSidebarCustom({ chat: [] })).toEqual({ chat: [["title"]] });
    expect(parseSidebarCustom({ toolbar: 3 })).toEqual(DEFAULT_SIDEBAR_CUSTOM);
    expect(parseSidebarCustom(null)).toEqual(DEFAULT_SIDEBAR_CUSTOM);
  });

  it("keeps an emptied toolbar empty, and stores nothing for the usual lines", () => {
    expect(parseSidebarCustom(withToolbar({}, []))).toEqual({ toolbar: [] });
    expect(withToolbar({ toolbar: [["new"]] }, toolbar)).toEqual({});
    expect(withChat({ chat: [["title"]] }, "activity", chat)).toEqual({});
    expect(chatLines({}, "projects")).toEqual([["title", "time"]]);
  });
});

describe("a button's look", () => {
  it("boxes Search, New chat and Add project, and makes one button on a line long", () => {
    const longs = (custom: SidebarCustom, line: SidebarToolId[]) =>
      line.filter((tool) => toolLook(custom, tool, line).long);
    expect(SIDEBAR_TOOLS.filter((tool) => toolLook({}, tool, [tool]).box)).toEqual(["search", "new", "add"]);
    expect(longs({}, ["new", "search", "add"])).toEqual(["search"]);
    expect(longs({}, ["add", "new"])).toEqual(["add"]);
    const line: SidebarToolId[] = ["search", "new", "add"];
    const long = withLong(withBox({}, "new", false), "new", line, true);
    expect(long.looks).toEqual({ new: { box: false, long: true } });
    expect(longs(long, line)).toEqual(["new"]);
    expect(longs(withLong(long, "add", line, true), line)).toEqual(["add"]);
    expect(longs(withLong({}, "search", line, false), line)).toEqual([]);
    // Two long ones dragged together: the first stays long.
    expect(longs({ looks: { prs: { long: true }, add: { long: true } } }, ["prs", "add"])).toEqual(["prs"]);
  });

  it("reads looks back and drops what it does not know", () => {
    const looks = { new: { box: true, long: "yes" }, prs: { long: false }, add: 3, nope: { box: true } };
    expect(parseSidebarCustom({ looks })).toEqual({ looks: { new: { box: true }, prs: { long: false } } });
    expect(parseSidebarCustom({ looks: { add: null } })).toEqual({});
  });
});

describe("lines", () => {
  it("moves a piece along a line, to another and to a new one, and drops a line left empty", () => {
    expect(moveItem(toolbar, "add", 0, "search")).toEqual([["add", "search", "new"], ["buddies"], ["prs"]]);
    expect(moveItem(toolbar, "buddies", 2)).toEqual([
      ["search", "new", "add"],
      ["prs", "buddies"],
    ]);
    expect(moveItem(toolbar, "new", "new")).toEqual([["search", "add"], ["buddies"], ["prs"], ["new"]]);
    expect(moveItem(toolbar, "prs", "hidden")).toEqual([["search", "new", "add"], ["buddies"]]);
  });

  it("swaps a line with the one above", () => {
    expect(raiseLine(toolbar, 2)).toEqual([["search", "new", "add"], ["prs"], ["buddies"]]);
    expect(raiseLine(toolbar, 0)).toBe(toolbar);
  });

  it("hides a piece and puts it back beside the same ones", () => {
    const without = togglePart(chat, "pr");
    expect(without[1]).toEqual(["project", "branch"]);
    expect(hiddenItems<ChatPart>(without, CHAT_DETAILS)).toEqual(["pr", "changes"]);
    expect(togglePart(without, "pr")).toEqual(chat);
    expect(togglePart(chat, "changes")[0]).toEqual(["agent", "title", "changes", "time"]);
    expect(toggleTool([["prs"]], "new")).toEqual([["prs"], ["new"]]);
  });

  it("keeps the title on the first line", () => {
    expect(togglePart(chat, "title")).toBe(chat);
    expect(withChat({}, "activity", moveItem<ChatPart>(chat, "title", 1))).toEqual({});
  });
});
