import { describe, expect, it } from "vitest";

import { isPanelTool, isPanelToolCall, runsWithoutAsking } from "./index.js";

describe("isPanelToolCall", () => {
  it("knows the browser and Mobile panel tools in each agent's naming", () => {
    for (const name of [
      "mcp__zli-browser__browser_open",
      "mcp__zli-mobile__mobile_tap",
      "zli-browser___browser_click",
      "zli-mobile_mobile_open_url",
      "zli-browser:browser_screenshot",
      "zli-mobile/mobile_propose",
      "browser_fill (zli-browser MCP Server)",
    ])
      expect(isPanelToolCall(name), name).toBe(true);
  });

  it("leaves everything else to the person", () => {
    for (const name of [
      "Bash",
      "browser_open",
      "mcp__zli-browser__browser_evaluate",
      "mcp__zli-mobile__mobile_install",
      "mcp__zli-mobile__mobile_boot",
      "mcp__zli-mobile__mobile_shutdown",
      "mcp__zli-mobile__mobile_device_settings",
      "mcp__zli-browser__mobile_tap",
      "mcp__zli-browser-tools__browser_open",
      "mcp__playwright__browser_click",
      "mcp__zli_browser__browser_open",
      "zli_mobile_mobile_tap",
      "browser_click (zli_browser MCP Server)",
      "browser_click (zli-browser-tools MCP Server)",
      "browser_click (playwright MCP Server)",
      "rm -rf build # zli-browser_browser_open",
    ])
      expect(isPanelToolCall(name), name).toBe(false);
    expect(isPanelTool("zli-browser", "browser_open")).toBe(true);
    expect(isPanelTool("zli_browser", "browser_open")).toBe(false);
    expect(isPanelTool("playwright", "browser_open")).toBe(false);
  });
});

describe("runsWithoutAsking", () => {
  it("asks for the panels while an agent only plans, and never for buddy tools", () => {
    expect(runsWithoutAsking("mcp__zli-browser__browser_open", "supervised")).toBe(true);
    expect(runsWithoutAsking("mcp__zli-browser__browser_open", "read-only")).toBe(false);
    expect(runsWithoutAsking("mcp__zli__task_done", "read-only")).toBe(true);
    expect(runsWithoutAsking("Bash", "supervised")).toBe(false);
  });
});
