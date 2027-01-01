import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { SandboxConnectionStore } from "./SandboxConnectionStore.js";

let folder: string;
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "zli-connections-"));
});
afterEach(() => rm(folder, { recursive: true, force: true }));

const codec = {
  available: async () => true,
  encrypt: async (text: string) => Buffer.from([...text].reverse().join("")),
  decrypt: async (sealed: Buffer) => [...sealed.toString()].reverse().join(""),
};
const path = () => join(folder, "sandbox-connections.json");

describe("SandboxConnectionStore", () => {
  it("keeps sign-ins sealed, shows only their last characters, and reads them again after a restart", async () => {
    const store = new SandboxConnectionStore(path(), codec);
    await store.setProvider("e2b");
    await store.saveSignIn({ agent: "codex", secret: "sk-secret-value-1234" });
    await store.setGitHub("github_pat_secret_9876", "octo");
    expect(await readFile(path(), "utf8")).not.toMatch(/sk-secret|github_pat/u);
    const again = new SandboxConnectionStore(path(), codec);
    expect(again.shown()).toMatchObject({
      provider: "e2b",
      signIns: [{ agent: "codex", hint: "ends in 1234" }],
      github: { login: "octo", hint: "ends in 9876" },
    });
    expect(await again.signIn("codex")).toBe("sk-secret-value-1234");
    expect(await again.gitHubToken()).toBe("github_pat_secret_9876");
    await again.removeSignIn("codex");
    await again.setGitHub(undefined);
    expect(new SandboxConnectionStore(path(), codec).shown()).toMatchObject({ signIns: [] });
    expect(again.shown().github).toBeUndefined();
  });

  it("saves nothing without a real keychain", async () => {
    const store = new SandboxConnectionStore(path(), { ...codec, weak: () => true });
    await expect(store.saveSignIn({ agent: "codex", secret: "sk-1" })).rejects.toThrow("no system keychain");
    expect(store.shown().signIns).toEqual([]);
  });

  it("gives the copy of the same service and agent, and none while copies are off", async () => {
    const store = new SandboxConnectionStore(path(), codec);
    const copy = {
      provider: "e2b" as const,
      copyId: "c1",
      agent: "codex" as const,
      createdAt: "2026-12-31T00:00:00.000Z",
    };
    await store.addCopy(copy);
    expect(store.copyFor("e2b", "codex")).toEqual(copy);
    expect(store.copyFor("e2b", "claude-code")).toBeUndefined();
    expect(store.copyFor("morph", "codex")).toBeUndefined();
    await store.setKeepCopies(false);
    expect(store.copyFor("e2b", "codex")).toBeUndefined();
    await store.removeCopy(copy);
    expect(store.shown().copies).toEqual([]);
  });

  it("remembers which service and which commands the person agreed to", async () => {
    const store = new SandboxConnectionStore(path(), codec);
    expect([store.hasAgreed("e2b"), store.knowsCommands("h1")]).toEqual([false, false]);
    await Promise.all([store.agree("e2b"), store.agreeToCommands("h1")]);
    const again = new SandboxConnectionStore(path(), codec);
    expect([again.hasAgreed("e2b"), again.hasAgreed("morph"), again.knowsCommands("h1")]).toEqual([true, false, true]);
  });
});
