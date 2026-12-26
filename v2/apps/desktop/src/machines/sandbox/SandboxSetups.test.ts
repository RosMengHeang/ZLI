import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { CloudProviderId, RuntimeProjection, SandboxSetupSave, SandboxStatus } from "@zli-v2/contracts";
import { afterEach, describe, expect, it } from "vitest";

import type { KeychainCodec } from "../../security/secretsKey.js";
import { SandboxSetupStore } from "./SandboxSetupStore.js";
import { hide, SandboxSetups, type SetupMachineLink } from "./SandboxSetups.js";

const TOKEN = "github_pat_abc123";
const MACHINE = "3f0e7a52-6b1c-4a59-9a0d-0c8f0f7d1a11";

const codec = {
  available: async () => true,
  encrypt: async (value: string) => Buffer.from([...value].reverse().join("")),
  decrypt: async (value: Buffer) => [...value.toString()].reverse().join(""),
} as unknown as KeychainCodec;

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function storePath(): string {
  const folder = mkdtempSync(join(tmpdir(), "zli-setups-"));
  folders.push(folder);
  return join(folder, "sandbox-setups.json");
}

const setupOf = (patch: Partial<SandboxSetupSave> = {}): SandboxSetupSave => ({
  repo: "octocat/hello",
  packages: [],
  commands: [],
  secrets: [],
  ...patch,
});

function harness(
  options: {
    provider?: CloudProviderId;
    working?: boolean;
    answer?: (script: string) => { code: number; stdout: string };
    github?: (path: string) => { status: number; body?: unknown };
  } = {},
) {
  const path = storePath();
  const store = new SandboxSetupStore(path, codec);
  const scripts: string[] = [];
  const registered: string[] = [];
  const limits: (readonly string[] | undefined)[] = [];
  const busy: boolean[] = [];
  const seen: SandboxStatus[] = [];
  let restarts = 0;
  const projection = {
    projects: [],
    threads: options.working ? [{ status: "working" }] : [],
  } as unknown as RuntimeProjection;
  const machine: SetupMachineLink = {
    provider: options.provider ?? "instabox",
    label: "box",
    runScript: async (script) => {
      scripts.push(script);
      const given = options.answer?.(script);
      const value = script.includes("git clone")
        ? " /home/me/projects/hello"
        : script.includes('env.d"')
          ? " changed"
          : "";
      return { code: 0, stdout: `Welcome to the box\nzli-setup-ok${value}\n`, stderr: "", ...given } as never;
    },
    command: async ({ command }) => {
      if (command.type === "project.register") registered.push(command.path);
      return { accepted: true } as never;
    },
    projection: () => projection,
    restart: async () => {
      restarts += 1;
    },
  };
  const fetch = (async (url: string) => {
    const route = new URL(url).pathname;
    const given =
      options.github?.(route) ??
      (route === "/user"
        ? { status: 200, body: { login: "octocat", id: 7, name: "Mona" } }
        : { status: 200, body: { full_name: "octocat/hello" } });
    return { status: given.status, ok: given.status < 300, text: async () => JSON.stringify(given.body) };
  }) as never;
  const setups = new SandboxSetups({
    store,
    fetch,
    machine: (machineId) => (machineId === MACHINE ? machine : undefined),
    setWebsites: async (_machineId, domains) => void limits.push(domains),
    awake: () => undefined,
    busy: (_machineId, now) => void busy.push(now),
    changed: (status) => void seen.push(status),
  });
  return { setups, store, path, scripts, registered, limits, busy, seen, restarts: () => restarts };
}

describe("SandboxSetupStore", () => {
  it("keeps secret values and the token sealed on disk and out of what the window sees", async () => {
    const { setups, store, path } = harness();
    const saved = await setups.save(
      setupOf({ secrets: [{ name: "DB_URL", value: "postgres://secret" }], githubToken: TOKEN }),
    );
    expect(saved).toMatchObject({ secretNames: ["DB_URL"], hasGitHubToken: true });
    const text = readFileSync(path, "utf8") + JSON.stringify(setups.list());
    expect(text).not.toContain("postgres://secret");
    expect(text).not.toContain(TOKEN);
    expect(await store.secrets("OCTOCAT/hello")).toEqual({ values: { DB_URL: "postgres://secret" }, token: TOKEN });
  });

  it("keeps saved values that were not typed again, and forgets the ones left out", async () => {
    const { setups, store, path } = harness();
    await setups.save(
      setupOf({
        secrets: [
          { name: "A", value: "one" },
          { name: "B", value: "two" },
        ],
        githubToken: TOKEN,
      }),
    );
    await setups.save(setupOf({ secrets: [{ name: "A" }] }));
    expect(await store.secrets("octocat/hello")).toEqual({ values: { A: "one" }, token: TOKEN });
    await setups.save(setupOf({ githubToken: null }));
    expect(await new SandboxSetupStore(path, codec).secrets("octocat/hello")).toEqual({ values: {}, token: undefined });
  });

  it("saves no secret without a system keychain", async () => {
    const store = new SandboxSetupStore(storePath(), { ...codec, available: async () => false } as KeychainCodec);
    await expect(store.save(setupOf({ secrets: [{ name: "A", value: "x" }] }))).rejects.toThrow("no system keychain");
    await expect(store.save(setupOf())).resolves.toMatchObject({ repo: "octocat/hello" });
  });
});

describe("SandboxSetups", () => {
  it("refuses a token that opens every repository, or cannot see this one, before saving", async () => {
    const classic = harness();
    await expect(classic.setups.save(setupOf({ githubToken: "ghp_wide" }))).rejects.toThrow("all of your repositories");
    expect(classic.setups.list()).toEqual([]);
    const blind = harness({
      github: (path) => (path === "/user" ? { status: 200, body: { login: "octocat" } } : { status: 404 }),
    });
    await expect(blind.setups.save(setupOf({ githubToken: TOKEN }))).rejects.toThrow("cannot see octocat/hello");
  });

  it("runs every saved part in order and reports it done", async () => {
    const { setups, scripts, registered, limits, busy, seen, restarts } = harness();
    await setups.save(
      setupOf({
        githubToken: TOKEN,
        packages: ["ripgrep"],
        commands: ["npm ci"],
        secrets: [{ name: "A", value: "one" }],
        websites: ["docs.example.com"],
      }),
    );
    const status = await setups.apply(MACHINE, "octocat/hello");
    expect(status.run).toMatchObject({
      state: "done",
      steps: ["github", "project", "packages", "secrets", "commands", "websites"],
    });
    expect(scripts).toHaveLength(5);
    expect(registered).toEqual(["/home/me/projects/hello"]);
    expect(limits[0]).toContain("docs.example.com");
    expect(limits[0]).toContain("github.com");
    expect(restarts()).toBe(1);
    expect(busy).toEqual([true, false]);
    expect(seen.map((entry) => entry.run?.step)).toContain("commands");
  });

  it("does not restart ZLI under a working agent, and says a restart is needed", async () => {
    const { setups, restarts } = harness({ working: true });
    await setups.save(setupOf({ secrets: [{ name: "A", value: "one" }] }));
    const status = await setups.apply(MACHINE, "octocat/hello");
    expect(restarts()).toBe(0);
    expect(status.run).toMatchObject({ state: "done", restartNeeded: true });
  });

  it("stops at the step that failed, with secrets taken out of its message", async () => {
    const { setups, scripts, busy } = harness({
      answer: (script) =>
        script.includes("npm ci")
          ? { code: 1, stdout: "zli-setup-error Command 1 failed: npm ci\nbad key s3cret-value\n" }
          : (undefined as never),
    });
    await setups.save(setupOf({ commands: ["npm ci"], secrets: [{ name: "KEY", value: "s3cret-value" }] }));
    const status = await setups.apply(MACHINE, "octocat/hello");
    expect(status.run).toMatchObject({
      state: "failed",
      step: "commands",
      message: "Command 1 failed: npm ci\n\nbad key ***",
    });
    expect(scripts.at(-1)).toContain("npm ci");
    expect(busy).toEqual([true, false]);
  });

  it("refuses a website limit where the service has none", async () => {
    const { setups, scripts } = harness({ provider: "freestyle" });
    await setups.save(setupOf({ websites: [] }));
    await expect(setups.apply(MACHINE, "octocat/hello")).rejects.toThrow("cannot limit websites");
    expect(scripts).toEqual([]);
    const status = await setups.apply(MACHINE, "octocat/hello", { anyWebsite: true });
    expect(status).toMatchObject({ run: { state: "done", steps: ["project"] } });
    expect(status.websites).toBeUndefined();
    expect(setups.list()[0]?.websites).toEqual([]);
  });

  it("removes the GitHub sign-in it made once a setup without a token runs, also after a failed run", async () => {
    let fail = true;
    const { setups, store, scripts } = harness({
      answer: (script) =>
        fail && script.includes("git clone") ? { code: 1, stdout: "zli-setup-error No\n" } : (undefined as never),
    });
    await setups.save(setupOf({ githubToken: TOKEN }));
    await setups.apply(MACHINE, "octocat/hello");
    expect(store.machine(MACHINE)).toMatchObject({ outcome: "failed", github: true });
    fail = false;
    await setups.save(setupOf({ githubToken: null }));
    const { run } = await setups.apply(MACHINE, "octocat/hello");
    expect(run?.steps).toEqual(["signout", "project", "secrets"]);
    expect(store.machine(MACHINE)?.github).toBeUndefined();
    expect(scripts.some((script) => script.includes("gh auth logout"))).toBe(true);
    expect((await setups.apply(MACHINE, "octocat/hello")).run?.steps).toEqual(["project", "secrets"]);
  });

  it("lifts an earlier limit when the setup no longer has one", async () => {
    const { setups, limits } = harness();
    await setups.save(setupOf({ websites: ["a.example.com"] }));
    await setups.apply(MACHINE, "octocat/hello");
    await setups.save(setupOf());
    const status = await setups.apply(MACHINE, "octocat/hello");
    expect(limits.at(-1)).toBeUndefined();
    expect(limits).toHaveLength(2);
    expect(status.websites).toBeUndefined();
  });

  it("remembers that setup was asked for until it is closed", () => {
    const { setups, seen } = harness();
    setups.want(MACHINE, true);
    setups.want(MACHINE, true);
    expect(seen.map((entry) => entry.wanted)).toEqual([true]);
    setups.want(MACHINE, false);
    expect(setups.status(MACHINE).wanted).toBe(false);
  });
});

describe("hide", () => {
  it("takes out longer values first, and leaves very short ones", () => {
    expect(hide("token-long token ab", ["token", "token-long", "ab"])).toBe("*** *** ab");
    expect(hide("line-two-of-the-key x", ["line-one-of-the-key\nline-two-of-the-key"])).toBe("*** x");
  });
});
