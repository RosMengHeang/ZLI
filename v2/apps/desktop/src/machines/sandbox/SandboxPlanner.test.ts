import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { KeychainCodec } from "../../security/secretsKey.js";
import { hashCommands } from "./detectSetup.js";
import { SandboxConnectionStore } from "./SandboxConnectionStore.js";
import { SandboxPlanner } from "./SandboxPlanner.js";
import { SandboxSetupStore } from "./SandboxSetupStore.js";

const codec = {
  available: async () => true,
  encrypt: async (value: string) => Buffer.from([...value].reverse().join("")),
  decrypt: async (value: Buffer) => [...value.toString()].reverse().join(""),
} as unknown as KeychainCodec;

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function harness(files: Record<string, string>, remote?: string) {
  const path = mkdtempSync(join(tmpdir(), "zli-plan-"));
  folders.push(path);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(path, name), text);
  const store = new SandboxSetupStore(join(path, "setups.json"), codec);
  const connections = new SandboxConnectionStore(join(path, "connections.json"), codec);
  const planner = new SandboxPlanner({
    setups: {
      setup: (repo) => store.get(repo),
      secrets: (repo) => store.secrets(repo),
      save: (input) => store.save(input),
    },
    connections,
    folder: (id) => (id === "tree" ? { projectId: "p", name: "My App", path } : undefined),
    remote: async () => remote,
  });
  return { planner, store, connections };
}

describe("SandboxPlanner", () => {
  it.each([
    "https://github.com/octocat/hello.git",
    "https://someone:token@github.com/octocat/hello",
    "git@github.com:octocat/hello.git",
    "ssh://git@github.com/octocat/hello.git",
  ])("knows the repository from %s", async (remote) => {
    expect((await harness({}, remote).planner.plan("tree")).repo).toBe("octocat/hello");
  });

  it("does not take another host for GitHub", async () => {
    expect((await harness({}, "https://gitlab.com/octocat/hello.git").planner.plan("tree")).repo).toBeUndefined();
  });

  it("runs nothing until the person agreed to a setup, then keeps it with the values from .env they allowed", async () => {
    const { planner, store } = harness({ ".env": "API_KEY=abc\nOTHER=no\n" }, "https://github.com/octocat/hello");
    expect(await planner.spec("tree")).toMatchObject({ packages: [], commands: [], secrets: {} });
    const plan = await planner.save({
      worktreeId: "tree" as never,
      setup: {
        packages: [],
        commands: ["npm ci"],
        secrets: [{ name: "API_KEY", fromEnvFile: true }, { name: "OTHER" }],
      },
    });
    expect(plan.setup).toEqual({ packages: [], commands: ["npm ci"], secretNames: ["API_KEY"], worked: false });
    expect(JSON.stringify(plan)).not.toContain("abc");
    expect((await store.secrets("octocat/hello")).values).toEqual({ API_KEY: "abc" });
    expect(await planner.spec("tree")).toMatchObject({
      key: "octocat/hello",
      commands: ["npm ci"],
      secrets: { API_KEY: "abc" },
    });
  });

  it("keeps a setup without a repository until ZLI closes, with values not typed again", async () => {
    const { planner } = harness({});
    const save = (value?: string) =>
      planner.save({
        worktreeId: "tree" as never,
        setup: { packages: [], commands: ["make"], secrets: [{ name: "KEY", ...(value ? { value } : {}) }] },
      });
    await save("one");
    await save();
    expect(await planner.spec("tree")).toMatchObject({ key: "local/my-app", secrets: { KEY: "one" } });
    planner.worked("tree");
    expect((await planner.plan("tree")).setup?.worked).toBe(true);
  });

  it("remembers the zli.json commands that were on screen when the setup was saved", async () => {
    const { planner, connections } = harness({
      "zli.json": JSON.stringify({ version: 1, worktree: { setup: ["make"] } }),
    });
    await planner.save({ worktreeId: "tree" as never, setup: { packages: [], commands: [], secrets: [] } });
    expect(connections.knowsCommands(hashCommands(["make"]))).toBe(true);
    expect(connections.knowsCommands(hashCommands(["make", "curl"]))).toBe(false);
  });
});
