import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, toNamespacedPath } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { GitProcess } from "../git/GitProcess.js";
import { repositoryTemplate } from "../testing/repositoryTemplate.js";
import { excludePathspecs, oversizedUntracked, sweepTempObjects, tempObjectNames } from "./untrackedLimits.js";

const limits = { maxFileBytes: 1024, maxFolderFiles: 3 };
const git = new GitProcess();
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

const emptyRepository = repositoryTemplate(async (folder) => {
  await git.run(["init"], { cwd: folder });
});

async function repo(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "zli-untracked-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  await emptyRepository(directory);
  return directory;
}

async function files(folder: string, count: number, bytes = 10): Promise<void> {
  await mkdir(folder, { recursive: true });
  for (let index = 0; index < count; index += 1) await writeFile(join(folder, `f${index}.txt`), "x".repeat(bytes));
}

describe("oversizedUntracked", () => {
  it("leaves out an untracked file over the size limit", async () => {
    const cwd = await repo();
    await writeFile(join(cwd, "big.bin"), "x".repeat(2048));
    await writeFile(join(cwd, "small.txt"), "x".repeat(10));
    expect(await oversizedUntracked(git, cwd, limits)).toEqual(["big.bin"]);
  });

  it("leaves out an untracked folder with too many files", async () => {
    const cwd = await repo();
    await files(join(cwd, "build"), 4);
    await files(join(cwd, "few"), 3);
    expect(await oversizedUntracked(git, cwd, limits)).toEqual(["build"]);
  });

  it("lists a big file inside an untracked folder under the folder limit", async () => {
    const cwd = await repo();
    await files(join(cwd, "few"), 1);
    await writeFile(join(cwd, "few", "a.bin"), "x".repeat(2048));
    expect(await oversizedUntracked(git, cwd, limits)).toEqual(["few/a.bin"]);
  });

  it("ignores files git already ignores", async () => {
    const cwd = await repo();
    await writeFile(join(cwd, ".gitignore"), "out/\n");
    await files(join(cwd, "out"), 10, 2048);
    expect(await oversizedUntracked(git, cwd, limits)).toEqual([]);
  });

  it("does not list big ignored files inside an untracked folder, which git add refuses", async () => {
    const cwd = await repo();
    await writeFile(join(cwd, ".gitignore"), "*.log\nlogs/\n");
    await mkdir(join(cwd, "shots", "logs"), { recursive: true });
    await writeFile(join(cwd, "shots", "a.txt"), "a");
    await writeFile(join(cwd, "shots", "logs", "big.bin"), "x".repeat(2048));
    await writeFile(join(cwd, "shots", "ünï.log"), "x".repeat(2048));
    expect(await oversizedUntracked(git, cwd, limits)).toEqual([]);
    await writeFile(join(cwd, "shots", "big.bin"), "x".repeat(2048));
    const found = await oversizedUntracked(git, cwd, { ...limits, maxFolderFiles: 10 });
    expect(found).toEqual(["shots/big.bin"]);
    await git.run(["add", "--all", "--", ".", ...excludePathspecs(found)], { cwd });
    const added = await git.run(["ls-files"], { cwd });
    expect(added.stdout.trim().split("\n")).toEqual([".gitignore", "shots/a.txt"]);
  });

  it("keeps a folder whose many big files are all ignored", async () => {
    const cwd = await repo();
    await writeFile(join(cwd, ".gitignore"), "*.bin\n");
    await files(join(cwd, "media"), 1);
    for (let index = 0; index < 21; index += 1) await writeFile(join(cwd, "media", `v${index}.bin`), "x".repeat(2048));
    expect(await oversizedUntracked(git, cwd, { maxFileBytes: 1024, maxFolderFiles: 100 })).toEqual([]);
  });

  it("leaves out a whole folder with many big files, so the exclude list stays short", async () => {
    const cwd = await repo();
    await mkdir(join(cwd, "media"));
    for (let index = 0; index < 21; index += 1) await writeFile(join(cwd, "media", `v${index}.bin`), "x".repeat(2048));
    expect(await oversizedUntracked(git, cwd, { maxFileBytes: 1024, maxFolderFiles: 100 })).toEqual(["media"]);
  });

  it("keeps a folder whose ignored files alone are over the folder limit", async () => {
    const cwd = await repo();
    await writeFile(join(cwd, ".gitignore"), "node_modules/\n*.log\n");
    await files(join(cwd, "app", "src"), 3);
    await files(join(cwd, "app", "node_modules", "pkg"), 10);
    for (let index = 0; index < 10; index += 1) await writeFile(join(cwd, "app", `${index}.log`), "x");
    expect(await oversizedUntracked(git, cwd, limits)).toEqual([]);
    await writeFile(join(cwd, "app", "src", "big.bin"), "x".repeat(2048));
    expect(await oversizedUntracked(git, cwd, { ...limits, maxFolderFiles: 4 })).toEqual(["app/src/big.bin"]);
    await files(join(cwd, "app", "more"), 3);
    expect(await oversizedUntracked(git, cwd, limits)).toEqual(["app"]);
  });

  it("leaves out Git repositories inside the folder, which git add refuses or stores without their files", async () => {
    const cwd = await repo();
    for (const path of ["nested", join("tools", "deep")]) {
      await files(join(cwd, path), 10);
      await git.run(["init"], { cwd: join(cwd, path) });
    }
    await writeFile(join(cwd, "tools", "a.txt"), "a");
    const found = await oversizedUntracked(git, cwd, limits);
    expect(found).toEqual(["nested", "tools/deep"]);
    await git.run(["add", "--all", "--", ".", ...excludePathspecs(found)], { cwd });
    expect((await git.run(["ls-files"], { cwd })).stdout.trim()).toBe("tools/a.txt");
  });

  it.runIf(process.platform === "win32")(
    "leaves out names and paths that Git cannot read on Windows, which fail or skip the add",
    async () => {
      const cwd = await repo();
      const write = async (...path: string[]) => {
        const at = toNamespacedPath(join(cwd, ...path));
        await mkdir(dirname(at), { recursive: true });
        await writeFile(at, "x");
      };
      await write("a.txt");
      await write("nullable.txt");
      const long = [join("deep", "d".repeat(120)), "f".repeat(250 - cwd.length)] as const;
      await write(...long, "file.txt");
      await write("deep", "e".repeat(100), "g".repeat(150));
      // Node changes such names on the way to Windows unless the path is written this way.
      for (const name of ["nul", "aux.txt", "tail."]) await writeFile(`\\\\?\\${join(cwd, "deep")}\\${name}`, "x");
      await writeFile(`\\\\?\\${cwd}\\nul`, "x");
      const found = await oversizedUntracked(git, cwd, { ...limits, maxFolderFiles: 100 });
      expect(found).toEqual(
        [
          "deep/aux.txt",
          `deep/${"d".repeat(120)}/${"f".repeat(250 - cwd.length)}`,
          `deep/${"e".repeat(100)}/${"g".repeat(150)}`,
          "deep/nul",
          "deep/tail.",
          "nul",
        ].sort(),
      );
      const add = ["add", "--all", "--", ".", ...excludePathspecs(found)];
      await git.run(add, { cwd });
      expect((await git.run(["ls-files"], { cwd })).stdout.trim().split("\n")).toEqual(["a.txt", "nullable.txt"]);

      await git.run(["config", "core.longpaths", "true"], { cwd });
      const names = ["deep/aux.txt", "deep/nul", "deep/tail.", "nul"];
      expect(await oversizedUntracked(git, cwd, { ...limits, maxFolderFiles: 100 })).toEqual(names);
    },
  );

  it("handles odd folder names", async () => {
    const cwd = await repo();
    for (const name of ["big dir", "[odd]", "ünï"]) await files(join(cwd, name), 4);
    expect(await oversizedUntracked(git, cwd, limits)).toEqual(["[odd]", "big dir", "ünï"]);
  });
});

describe("sweepTempObjects", () => {
  it("removes only old temp folders", async () => {
    const objects = await mkdtemp(join(tmpdir(), "zli-objects-"));
    cleanup.push(() => rm(objects, { recursive: true, force: true }));
    const now = Date.now();
    const old = new Date(now - 11 * 60_000);
    for (const name of ["tmp_objdir-bulk-fsync-old", "tmp_objdir-bulk-fsync-new", "pack"]) {
      await mkdir(join(objects, name));
      await writeFile(join(objects, name, "x"), "x");
    }
    await utimes(join(objects, "tmp_objdir-bulk-fsync-old"), old, old);
    await utimes(join(objects, "pack"), old, old);
    expect(await sweepTempObjects(objects, now)).toBe(1);
    expect((await readdir(objects)).sort()).toEqual(["pack", "tmp_objdir-bulk-fsync-new"]);
  });

  it("removes temp folders a killed add just made, whatever their age", async () => {
    const objects = await mkdtemp(join(tmpdir(), "zli-objects-"));
    cleanup.push(() => rm(objects, { recursive: true, force: true }));
    await mkdir(join(objects, "tmp_objdir-bulk-fsync-other"));
    const before = await tempObjectNames(objects);
    await mkdir(join(objects, "tmp_objdir-bulk-fsync-killed"));
    expect(await sweepTempObjects(objects, Date.now(), 0, before)).toBe(1);
    expect(await readdir(objects)).toEqual(["tmp_objdir-bulk-fsync-other"]);
  });

  it("returns 0 for a missing folder", async () => {
    expect(await sweepTempObjects(join(tmpdir(), "zli-no-such-objects-folder"), Date.now())).toBe(0);
  });
});

describe("excludePathspecs", () => {
  it("excludes each path literally", () => {
    expect(excludePathspecs(["big dir"])).toEqual([":(exclude,literal)big dir"]);
  });
});
