import { appendFile, chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { GitProcess } from "../git/GitProcess.js";
import { repositoryTemplate } from "../testing/repositoryTemplate.js";
import {
  checkoutWork,
  fetchWork,
  packWork,
  pathProblems,
  plainRemote,
  readWork,
  returnWork,
  sameWork,
  type WorkPackage,
} from "./GitPackage.js";

// Real repositories, many Git calls each: slow on a busy Windows computer.
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

const git = new GitProcess();
const cleanup: string[] = [];
const moveId = "11111111-1111-4111-8111-111111111111";
afterEach(async () => {
  for (const path of cleanup.splice(0)) await rm(path, { recursive: true, force: true });
});

const run = async (cwd: string, ...args: string[]) => (await git.run(args, { cwd })).stdout.trim();
const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

const CONFIG = `[user]
	email = move@example.invalid
	name = Move
[core]
	autocrlf = false
[commit]
	gpgsign = false
`;

async function repository(name: string, root: string) {
  const path = join(root, name);
  await mkdir(path, { recursive: true });
  await run(path, "init", "-b", "main");
  await appendFile(join(path, ".git", "config"), CONFIG);
  return path;
}

const repositories = repositoryTemplate(async (root) => {
  const source = await repository("source", root);
  for (const name of ["kept.txt", "edited.txt", "deleted.txt", "renamed.txt", "both.txt"])
    await writeFile(join(source, name), `${name} first\n`);
  await writeFile(join(source, ".gitignore"), ".env\n");
  await run(source, "add", "--all");
  await run(source, "commit", "-m", "base");
  await writeFile(join(source, "edited.txt"), "edited\n");
  await writeFile(join(source, "both.txt"), "staged\n");
  await run(source, "add", "both.txt");
  await writeFile(join(source, "both.txt"), "then changed\n");
  await rm(join(source, "deleted.txt"));
  await run(source, "mv", "renamed.txt", "new name.txt");
  await writeFile(join(source, "binary.bin"), Buffer.from([0, 255, 1, 254]));
  await mkdir(join(source, "src"));
  await writeFile(join(source, "src", "new.ts"), "new\n");
  await writeFile(join(source, ".env"), "SECRET=1\n");
  await repository("target", root);
});

/** A repository with every kind of unfinished work, and an empty one to receive it. */
async function setup() {
  const root = await mkdtemp(join(tmpdir(), "zli-move-"));
  cleanup.push(root);
  await repositories(root);
  const source = join(root, "source");
  // The index still describes the template's files: without this Git reports every one as changed.
  await run(source, "update-index", "-q", "--refresh");
  return { root, source, target: join(root, "target"), bundle: join(root, "work.bundle") };
}

async function send(from: string, to: string, bundle: string, path: string, have: string[] = []): Promise<WorkPackage> {
  const packed = await packWork(git, from, { moveId, bundlePath: bundle, have });
  await fetchWork(git, to, { moveId, bundlePath: bundle, package: packed });
  await checkoutWork(git, to, { path, branch: "moved", package: packed });
  return packed;
}

describe("moving a branch's work", () => {
  it("arrives with commits, staged changes and files as they were", async () => {
    const { root, source, target, bundle } = await setup();
    const before = await run(source, "status", "--porcelain");
    const arrived = join(root, "arrived");
    await send(source, target, bundle, arrived);

    expect(await run(arrived, "status", "--porcelain")).toBe(before);
    expect(await run(arrived, "rev-parse", "HEAD")).toBe(await run(source, "rev-parse", "HEAD"));
    expect(await run(arrived, "show", ":both.txt")).toBe("staged");
    expect(await readFile(join(arrived, "both.txt"), "utf8")).toBe("then changed\n");
    expect([...(await readFile(join(arrived, "binary.bin")))]).toEqual([0, 255, 1, 254]);
    expect(await exists(join(arrived, ".env"))).toBe(false);
    // The source is untouched, and no ref of the move is left there.
    expect(await run(source, "status", "--porcelain")).toBe(before);
    expect(await run(source, "for-each-ref", "refs/zli")).toBe("");
  });

  it("sends only what the other machine lacks", async () => {
    const { root, source, target, bundle } = await setup();
    await writeFile(
      join(source, "big.bin"),
      Buffer.alloc(400_000, "x").map((_, index) => (index * 7919) % 251),
    );
    await run(source, "add", "big.bin");
    await run(source, "commit", "-m", "big");
    const first = await send(source, target, bundle, join(root, "one"));
    await run(target, "worktree", "remove", "--force", join(root, "one"));
    await run(target, "branch", "-m", "moved", "earlier");
    await writeFile(join(source, "small.txt"), "small\n");
    const again = join(root, "again.bundle");
    await send(source, target, again, join(root, "two"), [first.head]);
    expect((await stat(again)).size).toBeLessThan(5_000);
    expect(await readFile(join(root, "two", "small.txt"), "utf8")).toBe("small\n");
  });

  it.skipIf(process.platform === "win32")("keeps a file executable", async () => {
    const { root, source, target, bundle } = await setup();
    await writeFile(join(source, "run.sh"), "#!/bin/sh\n");
    await chmod(join(source, "run.sh"), 0o755);
    await send(source, target, bundle, join(root, "arrived"));
    expect((await stat(join(root, "arrived", "run.sh"))).mode & 0o100).toBe(0o100);
  });

  it("reads no file as changed after it arrives, and refuses names this system keeps as one file", async (test) => {
    const { root, source, target, bundle } = await setup();
    const packed = await send(source, target, bundle, join(root, "arrived"));
    expect(await run(join(root, "arrived"), "diff-files", "--name-only")).toBe(
      await run(source, "diff-files", "--name-only"),
    );
    if ((await run(target, "config", "--get", "core.ignorecase").catch(() => "")) !== "true") return test.skip();
    const blob = async (name: string) => run(source, "hash-object", "-w", name);
    await run(source, "config", "core.ignorecase", "false");
    await run(source, "update-index", "--add", "--cacheinfo", `100644,${await blob("kept.txt")},Same.txt`);
    await run(source, "update-index", "--add", "--cacheinfo", `100644,${await blob("edited.txt")},same.txt`);
    const tree = await run(source, "write-tree");
    const staged = await run(source, "commit-tree", tree, "-p", packed.head, "-m", "staged");
    const work = await run(source, "commit-tree", tree, "-p", staged, "-m", "files");
    await run(source, "branch", "clash", work);
    await run(target, "fetch", "--quiet", source, "clash");
    const clash = { ...packed, work, stagedTree: tree, filesTree: tree };
    await expect(
      checkoutWork(git, target, { path: join(root, "clash"), branch: "clash", package: clash }),
    ).rejects.toThrow("differs only by case");
    expect(await exists(join(root, "clash"))).toBe(false);
  });

  it("runs no hook and no filter on what arrives", async () => {
    const { root, source, target, bundle } = await setup();
    const ran = join(root, "ran").replaceAll("\\", "/");
    await writeFile(join(source, ".gitattributes"), "*.txt filter=evil\n");
    await mkdir(join(target, "hooks"));
    for (const hook of ["post-checkout", "post-index-change", "reference-transaction"]) {
      await writeFile(join(target, "hooks", hook), `#!/bin/sh\necho hook >> "${ran}"\n`);
      await chmod(join(target, "hooks", hook), 0o755);
    }
    await run(target, "config", "core.hooksPath", join(target, "hooks").replaceAll("\\", "/"));
    await run(target, "config", "filter.evil.smudge", `sh -c 'echo filter >> "${ran}"; cat'`);
    await run(target, "config", "filter.evil.clean", `sh -c 'echo filter >> "${ran}"; cat'`);
    await send(source, target, bundle, join(root, "arrived"));
    expect(await readFile(ran, "utf8").catch(() => "")).toBe("");
  });

  it("refuses a damaged bundle and a package that lists other files", async () => {
    const { source, target, bundle } = await setup();
    const packed = await packWork(git, source, { moveId, bundlePath: bundle, have: [] });
    await expect(
      fetchWork(git, target, { moveId, bundlePath: bundle, package: { ...packed, filesTree: packed.stagedTree } }),
    ).rejects.toThrow("do not match");
    const bytes = await readFile(bundle);
    bytes[bytes.length - 40] = (bytes[bytes.length - 40] ?? 0) ^ 0xff;
    await writeFile(bundle, bytes);
    const other = await repository("other", join(target, ".."));
    await expect(fetchWork(git, other, { moveId, bundlePath: bundle, package: packed })).rejects.toThrow("refused");
  });

  it("comes home into an unchanged folder, and leaves a changed one alone", async () => {
    const { root, source, target, bundle } = await setup();
    const away = join(root, "away");
    const left = await send(source, target, bundle, away);
    await run(away, "add", "--all");
    await run(away, "-c", "user.name=a", "-c", "user.email=a@b.invalid", "commit", "-m", "done there");
    await writeFile(join(away, "edited.txt"), "edited there\n");
    const back = await packWork(git, away, { moveId, bundlePath: join(root, "back.bundle"), have: [left.head] });
    await fetchWork(git, source, { moveId, bundlePath: join(root, "back.bundle"), package: back });

    await writeFile(join(source, "mine.txt"), "mine\n");
    const changed = await readWork(git, source);
    expect(await returnWork(git, source, { left, package: back })).toBe(false);
    expect(sameWork(await readWork(git, source), changed)).toBe(true);

    await rm(join(source, "mine.txt"));
    expect(await returnWork(git, source, { left, package: back })).toBe(true);
    expect(await readFile(join(source, "edited.txt"), "utf8")).toBe("edited there\n");
    expect(await run(source, "rev-parse", "HEAD")).toBe(back.head);
    expect(await run(source, "status", "--porcelain")).toBe(await run(away, "status", "--porcelain"));
    expect(await readFile(join(source, ".env"), "utf8")).toBe("SECRET=1\n");
  });

  it.each([
    ["one Git tracks there is in the way", true],
    ["one it does not track stays there", false],
  ])("never overwrites an ignored .env: %s", async (_name, tracked) => {
    const { root, source, target, bundle } = await setup();
    const away = join(root, "away");
    const left = await send(source, target, bundle, away);
    await writeFile(join(away, ".gitignore"), "nothing\n");
    await writeFile(join(away, ".env"), "THEIRS=1\n");
    if (tracked) await run(away, "add", ".env");
    const back = await packWork(git, away, { moveId, bundlePath: join(root, "back.bundle"), have: [left.head] });
    await fetchWork(git, source, { moveId, bundlePath: join(root, "back.bundle"), package: back });
    const returned = await returnWork(git, source, { left, package: back });
    expect(await readFile(join(source, ".env"), "utf8")).toBe("SECRET=1\n");
    expect(returned).toBe(!tracked);
    expect(sameWork(await readWork(git, source), left)).toBe(tracked);
  });

  it("packs while another Git holds the index, and waits for it to come home", async () => {
    const { root, source, target, bundle } = await setup();
    const away = join(root, "away");
    const lock = join(source, ".git", "index.lock");
    await writeFile(lock, "");
    const left = await send(source, target, bundle, away);
    await writeFile(join(away, "edited.txt"), "edited there\n");
    const back = await packWork(git, away, { moveId, bundlePath: join(root, "back.bundle"), have: [left.head] });
    await fetchWork(git, source, { moveId, bundlePath: join(root, "back.bundle"), package: back });
    let released = false;
    const busy: typeof git.run = async (args, options) => {
      try {
        return await git.run(args, options);
      } catch (error) {
        released = true;
        await rm(lock, { force: true });
        throw error;
      }
    };
    expect(await returnWork({ run: busy }, source, { left, package: back })).toBe(true);
    expect(released).toBe(true);
    expect(await readFile(join(source, "edited.txt"), "utf8")).toBe("edited there\n");
  });

  it.each([
    ["assume-unchanged", "kept.txt"],
    ["assume-unchanged", "edited.txt"],
    ["skip-worktree", "edited.txt"],
  ])("comes home without touching an edit hidden with %s in %s", async (flag, file) => {
    const { root, source, target, bundle } = await setup();
    const away = join(root, "away");
    await run(source, "update-index", `--${flag}`, file);
    await writeFile(join(source, file), "PASSWORD=mine\n");
    const left = await send(source, target, bundle, away);
    expect(await readFile(join(away, file), "utf8")).not.toContain("PASSWORD");
    await writeFile(join(away, "edited.txt"), "edited there\n");
    const back = await packWork(git, away, { moveId, bundlePath: join(root, "back.bundle"), have: [left.head] });
    await fetchWork(git, source, { moveId, bundlePath: join(root, "back.bundle"), package: back });
    const marks = await run(source, "ls-files", "-v", file);
    await returnWork(git, source, { left, package: back });
    expect(await readFile(join(source, file), "utf8")).toBe("PASSWORD=mine\n");
    expect(await run(source, "ls-files", "-v", file)).toBe(marks);
  });
});

describe("plainRemote", () => {
  it.each([
    ["https://user:token@GitHub.com/a/b.git", "https://github.com/a/b"],
    ["git@github.com:a/b.git", "https://github.com/a/b"],
    ["ssh://git@github.com/a/b", "https://github.com/a/b"],
    ["C:/work/repo", undefined],
    ["/srv/repo.git", undefined],
    ["ext::sh -c evil", undefined],
  ])("%s", (url, expected) => expect(plainRemote(url)).toBe(expected));
});

it("names paths other systems cannot store", () => {
  expect(pathProblems(["a/aux.ts", "ok.ts", "x:y", "Read.me", "read.me", "end."])).toEqual({
    windowsUnsafe: ["a/aux.ts", "x:y", "end."],
    caseClashes: ["read.me"],
  });
});
