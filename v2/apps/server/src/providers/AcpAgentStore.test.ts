import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AcpAgentStore } from "./AcpAgentStore.js";
import { AcpRegistryClient, parseRegistryAgents, registryPlatformKey } from "./AcpRegistryClient.js";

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

describe("AcpRegistryClient", () => {
  it("maps platform keys and parses registry agents with builtInProvider hints", () => {
    expect(registryPlatformKey("darwin", "arm64")).toBe("darwin-aarch64");
    expect(registryPlatformKey("win32", "x64")).toBe("windows-x86_64");
    expect(registryPlatformKey("linux", "x64")).toBe("linux-x86_64");

    const agents = parseRegistryAgents({
      version: "1.0.0",
      agents: [
        {
          id: "auggie",
          name: "Auggie CLI",
          version: "1.3.0",
          distribution: { npx: { package: "@augmentcode/auggie@1.3.0", args: ["--acp"] } },
        },
        {
          id: "antigravity-acp",
          name: "Google Antigravity",
          distribution: { npx: { package: "agy", args: ["acp"] } },
        },
      ],
    });
    expect(agents).toHaveLength(2);
    expect(agents[0]?.builtInProvider).toBeUndefined();
    expect(agents[1]?.builtInProvider).toBe("antigravity");
  });

  it("fetches, caches, and resolves npx and uvx distributions", async () => {
    const dir = await makeTempDir();
    let calls = 0;
    const client = new AcpRegistryClient({
      cachePath: join(dir, "cache.json"),
      binsDir: join(dir, "bins"),
      fetchImpl: (async () => {
        calls += 1;
        return new Response(
          JSON.stringify({
            version: "1.0.0",
            agents: [
              {
                id: "auggie",
                name: "Auggie CLI",
                version: "1.3.0",
                distribution: {
                  npx: { package: "@augmentcode/auggie@1.3.0", args: ["--acp"], env: { FOO: "bar" } },
                },
              },
              {
                id: "py-agent",
                name: "Py Agent",
                distribution: {
                  uvx: { package: "py-acp-agent", args: ["serve"] },
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch,
    });

    const first = await client.list();
    expect(first.agents).toHaveLength(2);
    expect(first.fromCache).toBe(false);
    expect(calls).toBe(1);

    // Second call uses cache
    const second = await client.list();
    expect(second.fromCache).toBe(true);
    expect(calls).toBe(1);

    const npxLaunch = await client.resolveAndInstall("auggie");
    expect(npxLaunch.launch).toEqual({
      command: process.platform === "win32" ? "npx.cmd" : "npx",
      args: ["-y", "@augmentcode/auggie@1.3.0", "--acp"],
      env: { FOO: "bar" },
    });

    const uvxLaunch = await client.resolveAndInstall("py-agent");
    expect(uvxLaunch.launch).toEqual({
      command: "uvx",
      args: ["py-acp-agent", "serve"],
    });
  });
});
