import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AcpAgentStore } from "./AcpAgentStore.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "zli-acp-store-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("AcpAgentStore", () => {
  it("persists registry and custom ACP agents across reloads", async () => {
    const dir = await makeTempDir();
    const file = join(dir, "acp-agents.json");
    const store = new AcpAgentStore(file);

    const reg = await store.saveRegistryAgent({
      registryId: "auggie",
      name: "Auggie CLI",
      version: "1.3.0",
      description: "Augment Code agent",
      iconUrl: "https://cdn.agentclientprotocol.com/registry/v1/latest/auggie.svg",
      command: "npx",
      args: ["-y", "@augmentcode/auggie@1.3.0", "--acp"],
      env: { AUGMENT_DISABLE_AUTO_UPDATE: "1" },
    });
    expect(reg.id).toBe("acp:auggie");
    expect(reg.source).toBe("registry");

    const custom = await store.saveCustomAgent({
      name: "My Local Agent",
      command: "my-agent",
      args: ["--acp"],
      env: { MY_KEY: "123" },
    });
    expect(custom.id).toBe("acp:my-local-agent");
    expect(custom.source).toBe("custom");

    // Duplicate custom name gets numeric suffix
    const custom2 = await store.saveCustomAgent({
      name: "My Local Agent",
      command: "my-agent-2",
      args: [],
    });
    expect(custom2.id).toBe("acp:my-local-agent-2");

    // Reload from disk
    const reloaded = new AcpAgentStore(file);
    const all = await reloaded.load();
    expect(all.map((agent) => agent.id)).toEqual(["acp:auggie", "acp:my-local-agent", "acp:my-local-agent-2"]);

    // Remove one
    expect(await reloaded.remove("acp:auggie")).toBe(true);
    expect(await reloaded.remove("acp:auggie")).toBe(false);
    expect((await reloaded.list()).map((agent) => agent.id)).toEqual(["acp:my-local-agent", "acp:my-local-agent-2"]);
  });
});
