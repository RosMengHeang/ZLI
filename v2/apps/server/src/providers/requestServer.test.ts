import { expect, it } from "vitest";

import { requestServer } from "./ProviderReactor.js";

it("names a server only when every call in the request is its own", () => {
  const browser = { toolName: "mcp__zli-browser__browser_open" };
  expect(requestServer(browser)).toBe("zli-browser");
  expect(requestServer({ ...browser, toolUses: [browser, { toolName: "mcp__zli-browser__click" }] })).toBe(
    "zli-browser",
  );
  // One yes covers the shell command too, so nothing about the browser may answer it.
  expect(requestServer({ ...browser, toolUses: [browser, { toolName: "Execute" }] })).toBeUndefined();
});
