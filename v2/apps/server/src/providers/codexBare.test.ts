import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { bareCodexConfig } from "./codexBare.js";

const temps: string[] = [];
afterEach(async () => {
  for (const dir of temps.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function folder(config?: string, sub = "") {
  const dir = await mkdtemp(join(tmpdir(), "zli-codex-bare-"));
  temps.push(dir);
  if (config !== undefined) {
    await mkdir(join(dir, sub), { recursive: true });
    await writeFile(join(dir, sub, "config.toml"), config);
  }
  return dir;
}

describe("bareCodexConfig", () => {
  it("turns off the person's own servers, the folder's, plugins, apps, the shell and web search", async () => {
    const home = await folder(
      '[mcp_servers.docs]\ncommand = "x"\n[mcp_servers.docs.env]\nA = "1"\n[mcp_servers."linear"]\n',
    );
    const cwd = await folder("  [mcp_servers.local_one]\n", ".codex");
    expect(await bareCodexConfig(home, cwd)).toEqual({
      "features.plugins": false,
      "features.apps": false,
      "features.shell_tool": false,
      web_search: "disabled",
      "mcp_servers.docs.enabled": false,
      "mcp_servers.linear.enabled": false,
      "mcp_servers.local_one.enabled": false,
    });
  });

  it("starts without any config file", async () => {
    expect(Object.keys(await bareCodexConfig(await folder(), await folder()))).toHaveLength(4);
  });

  it("refuses a config whose servers it cannot name for sure", async () => {
    for (const config of [
      'mcp_servers = { docs = { command = "x" } }',
      'mcp_servers.docs.command = "x"',
      "[mcp_servers]\ndocs = {}",
      '[mcp_servers."my docs.server"]',
      '["mcp_servers".docs]',
    ])
      await expect(bareCodexConfig(await folder(config), await folder()), config).rejects.toThrow(/without tools/u);
  });
});
