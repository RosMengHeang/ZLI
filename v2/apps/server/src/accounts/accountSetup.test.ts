import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { shareUsualSetup } from "./accountSetup.js";

const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "zli-setup-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("shareUsualSetup", () => {
  it("links shared folders and copies settings, never the login", async () => {
    const home = await tempDir();
    const dir = await tempDir();
    await mkdir(join(home, ".factory", "droids", "reviewer"), { recursive: true });
    await writeFile(join(home, ".factory", "droids", "reviewer", "droid.json"), "{}");
    await writeFile(join(home, ".factory", "settings.json"), '{"theme":1}');
    await writeFile(join(home, ".factory", "mcp.json"), '{"mcpServers":{}}');
    await writeFile(join(home, ".factory", "auth.v2.keyring"), "secret");

    await shareUsualSetup("droid", dir, home);

    const shared = await readdir(join(dir, ".factory"));
    expect(shared.sort()).toEqual(["droids", "mcp.json", "settings.json"]);
    // The linked folder shows the usual setup's own files, new ones included.
    await writeFile(join(home, ".factory", "droids", "new.json"), "{}");
    expect((await readdir(join(dir, ".factory", "droids"))).sort()).toEqual(["new.json", "reviewer"]);
    expect(await readFile(join(dir, ".factory", "settings.json"), "utf8")).toBe('{"theme":1}');
  });

  it("never overwrites what the account already has", async () => {
    const home = await tempDir();
    const dir = await tempDir();
    await mkdir(join(home, ".factory", "skills"), { recursive: true });
    await writeFile(join(home, ".factory", "settings.json"), '{"theme":1}');
    await mkdir(join(dir, ".factory"), { recursive: true });
    await writeFile(join(dir, ".factory", "settings.json"), '{"own":true}');

    await shareUsualSetup("droid", dir, home);

    expect(await readFile(join(dir, ".factory", "settings.json"), "utf8")).toBe('{"own":true}');
    expect(await readdir(join(dir, ".factory"))).toContain("skills");
  });

  it("copies the shared folder when the system cannot link it", async () => {
    const home = await tempDir();
    const dir = await tempDir();
    await mkdir(join(home, ".claude", "agents"), { recursive: true });
    await writeFile(join(home, ".claude", "agents", "reviewer.md"), "# reviewer");

    // When the system cannot link, the folder is copied instead.
    await shareUsualSetup("claude-code", dir, home, process.platform, () => Promise.reject(new Error("no links")));

    expect(await readFile(join(dir, "agents", "reviewer.md"), "utf8")).toBe("# reviewer");
    expect((await lstat(join(dir, "agents"))).isSymbolicLink()).toBe(false);
  });

  it("shares a setup that is itself linked into place, as dotfiles tools do", async () => {
    const home = await tempDir();
    const dotfiles = await tempDir();
    const copied = await tempDir();
    const linked = await tempDir();
    await mkdir(join(dotfiles, "skills", "review"), { recursive: true });
    await writeFile(join(dotfiles, "settings.json"), '{"theme":1}');
    await mkdir(join(home, ".claude"), { recursive: true });
    await symlink(join(dotfiles, "skills"), join(home, ".claude", "skills"), "junction");
    // A file link needs rights a Windows user may not have, so there the settings are a plain file.
    if (process.platform === "win32") await writeFile(join(home, ".claude", "settings.json"), '{"theme":1}');
    else await symlink(join(dotfiles, "settings.json"), join(home, ".claude", "settings.json"));

    await shareUsualSetup("claude-code", linked, home);
    expect(await readdir(join(linked, "skills"))).toEqual(["review"]);
    expect(await readFile(join(linked, "settings.json"), "utf8")).toBe('{"theme":1}');

    await shareUsualSetup("claude-code", copied, home, process.platform, () => Promise.reject(new Error("no links")));
    expect((await lstat(join(copied, "skills"))).isDirectory()).toBe(true);
  });

  it("leaves agents without a share of their own, and missing sources, alone", async () => {
    const home = await tempDir();
    const dir = await tempDir();
    await shareUsualSetup("grok", dir, home);
    await shareUsualSetup("droid", dir, home);
    expect(await readdir(dir)).toEqual([]);
  });
});
