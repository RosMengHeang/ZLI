import { mkdir, mkdtemp, readFile, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { MAX_EDITABLE_FILE_BYTES, MAX_PREVIEW_FILE_BYTES, VIDEO_CHUNK_BYTES, WorktreeId } from "@zli-v2/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { GitProcess } from "../git/GitProcess.js";
import { ReviewService } from "../review/ReviewService.js";
import { repositoryTemplate } from "../testing/repositoryTemplate.js";
import { FileService, FileServiceError, parseStatus } from "./FileService.js";

const directories: string[] = [];

async function writeProject(root: string): Promise<void> {
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, "README.md"), "# Demo\nHello World\n");
  await writeFile(join(root, "src", "app.ts"), "export const greeting = 'hello';\nconsole.log(greeting);\n");
}

const copyRepository = repositoryTemplate(async (root) => {
  const git = new GitProcess();
  await git.run(["init", "-q"], { cwd: root });
  await git.run(["config", "user.email", "zli-files@example.invalid"], { cwd: root });
  await git.run(["config", "user.name", "ZLI Files"], { cwd: root });
  await git.run(["config", "core.autocrlf", "false"], { cwd: root });
  await writeFile(join(root, ".gitignore"), "dist/\n*.log\n");
  await writeProject(root);
  await git.run(["add", "."], { cwd: root });
  await git.run(["commit", "-q", "-m", "base"], { cwd: root });
});

/** A "repo" folder inside a temp folder of its own, so tests can put files next to it. */
async function emptyRoot(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "zli-files-"));
  directories.push(directory);
  return join(directory, "repo");
}

async function repository(): Promise<string> {
  const root = await emptyRoot();
  await copyRepository(root);
  return root;
}

/** The same files without Git, for reading and writing, which only use the file system. */
async function project(): Promise<string> {
  const root = await emptyRoot();
  await writeProject(root);
  return root;
}

afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function plainFolder(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "zli-files-plain-"));
  directories.push(directory);
  const root = join(directory, "app");
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, "node_modules", "dep"), { recursive: true });
  await writeFile(join(root, "index.html"), "<h1>Hello World</h1>\n");
  await writeFile(join(root, "src", "app.js"), "console.log('hello');\n");
  await writeFile(join(root, "node_modules", "dep", "index.js"), "hello\n");
  return root;
}

describe("FileService in a folder without Git", () => {
  it("lists the folder's files without Git state, skipping node_modules", async () => {
    const root = await plainFolder();

    await expect(new FileService().list(root)).resolves.toEqual({
      files: [{ path: "index.html" }, { path: "src/app.js" }],
      truncated: false,
    });
  });

  // Only a git with its translations installed fails without the fix; Git for Windows and Linux packages have them.
  it("lists the folder when the system language makes git answer in German", async () => {
    const root = await plainFolder();
    vi.stubEnv("LANGUAGE", "de");
    vi.stubEnv("LC_ALL", "en_US.UTF-8");
    try {
      expect((await new FileService().list(root)).files).toHaveLength(2);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("searches the folder's files", async () => {
    const root = await plainFolder();

    const result = await new FileService().search(root, "hello");

    expect(result.matches.map((match) => match.path).sort()).toEqual(
      expect.arrayContaining(["index.html", "src/app.js"]),
    );
  });
});

describe("FileService.list", () => {
  it("lists tracked and untracked files with their Git state, skipping ignored ones", async () => {
    const root = await repository();
    await mkdir(join(root, "dist"));
    await writeFile(join(root, "dist", "bundle.js"), "x");
    await writeFile(join(root, "debug.log"), "x");
    await writeFile(join(root, "src", "new file.ts"), "x");
    await writeFile(join(root, "src", "ünïcode.ts"), "x");
    await writeFile(join(root, "src", "app.ts"), "changed\n");
    await writeFile(join(root, "staged.ts"), "x");
    await new GitProcess().run(["add", "staged.ts"], { cwd: root });
    await rm(join(root, "README.md"));

    const result = await new FileService().list(root);

    expect(result).toEqual({
      files: [
        { path: ".gitignore" },
        { path: "README.md", status: "deleted", additions: 0, deletions: 2 },
        { path: "src/app.ts", status: "modified", additions: 1, deletions: 2 },
        { path: "src/new file.ts", status: "untracked" },
        { path: "src/ünïcode.ts", status: "untracked" },
        { path: "staged.ts", status: "added", additions: 1, deletions: 0 },
      ],
      truncated: false,
    });
  });

  it("maps status paths onto a folder inside the repository", async () => {
    const root = await repository();
    await writeFile(join(root, "src", "app.ts"), "changed\n");
    await writeFile(join(root, "README.md"), "changed\n");

    const result = await new FileService().list(join(root, "src"));

    expect(result.files).toEqual([{ path: "app.ts", status: "modified", additions: 1, deletions: 2 }]);
  });

  it("lists files without line counts in a repository that has no commits yet", async () => {
    const directory = await mkdtemp(join(tmpdir(), "zli-files-"));
    directories.push(directory);
    await new GitProcess().run(["init", "-q"], { cwd: directory });
    await writeFile(join(directory, "first.ts"), "x\n");

    const result = await new FileService().list(directory);

    expect(result.files).toEqual([{ path: "first.ts", status: "untracked" }]);
  });
});

describe("FileService.listSince", () => {
  it("leaves out a list the asker already holds, and sends it again once anything shown in it changes", async () => {
    const root = await repository();
    const service = new FileService();
    const first = await service.listSince(root);
    expect(first).toEqual({ ...(await service.list(root)), version: expect.stringMatching(/^[0-9a-f]{64}$/u) });
    expect(await service.listSince(root, first.version)).toEqual({
      files: [],
      truncated: false,
      version: first.version,
      unchanged: true,
    });

    await writeFile(join(root, "src", "app.ts"), "one\n");
    const edited = await service.listSince(root, first.version);
    expect(edited.unchanged).toBeUndefined();
    expect(edited.files).toContainEqual(expect.objectContaining({ path: "src/app.ts", additions: 1 }));

    // The same files with the same state, but another line count.
    await writeFile(join(root, "src", "app.ts"), "one\ntwo\nthree\n");
    const again = await service.listSince(root, edited.version);
    expect(again.files).toContainEqual(expect.objectContaining({ path: "src/app.ts", additions: 3 }));

    await writeFile(join(root, "new.ts"), "x");
    expect((await service.listSince(root, again.version)).files.map((file) => file.path)).toContain("new.ts");
    expect((await service.listSince(root, "something else")).files.length).toBeGreaterThan(0);
  });
});

describe("FileService.diff", () => {
  it("shows uncommitted changes against HEAD", async () => {
    const root = await repository();
    await writeFile(join(root, "src", "app.ts"), "export const greeting = 'hi';\nconsole.log(greeting);\n");

    const result = await new FileService().diff(root, "src/app.ts");

    expect(result).toMatchObject({ path: "src/app.ts", binary: false, truncated: false });
    expect(result.patch).toContain("-export const greeting = 'hello';");
    expect(result.patch).toContain("+export const greeting = 'hi';");
  });

  it("shows every line of an untracked file as added, and nothing for an unchanged file", async () => {
    const root = await repository();
    await writeFile(join(root, "src", "[new].ts"), "one\r\ntwo\r\n");
    const service = new FileService();

    expect((await service.diff(root, "src/[new].ts")).patch).toBe("@@ -0,0 +1,2 @@\n+one\n+two\n");
    expect(await service.diff(root, "README.md")).toEqual({
      path: "README.md",
      binary: false,
      patch: "",
      truncated: false,
    });
  });

  it("reports binary changes without a patch and refuses paths outside the worktree", async () => {
    const root = await repository();
    await writeFile(join(root, "blob.bin"), Buffer.from([0, 1, 2, 3]));
    const service = new FileService();

    expect(await service.diff(root, "blob.bin")).toMatchObject({ binary: true, patch: "" });
    await expect(service.diff(root, "../outside.ts")).rejects.toThrow("That file is outside the worktree.");
  });
});

describe("FileService.read", () => {
  it("reads UTF-8 text with a stable version", async () => {
    const root = await project();
    const service = new FileService();
    const first = await service.read(root, "src/app.ts");
    expect(first).toMatchObject({
      path: "src/app.ts",
      content: "export const greeting = 'hello';\nconsole.log(greeting);\n",
      binary: false,
      tooLarge: false,
      bom: false,
      lineEnding: "lf",
    });
    expect(first.version).toMatch(/^[0-9a-f]{64}$/u);
    expect((await service.read(root, "src/app.ts")).version).toBe(first.version);
  });

  it("strips a BOM and detects CRLF while keeping the content intact", async () => {
    const root = await project();
    await writeFile(join(root, "win.txt"), Buffer.from("\uFEFFone\r\ntwo\r\n", "utf8"));
    expect(await new FileService().read(root, "win.txt")).toMatchObject({
      content: "one\r\ntwo\r\n",
      bom: true,
      lineEnding: "crlf",
      size: 13,
    });
  });

  it("marks binary and invalid UTF-8 files without content", async () => {
    const root = await project();
    await writeFile(join(root, "image.bin"), Buffer.from([0x89, 0x50, 0x00, 0x47]));
    await writeFile(join(root, "latin1.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9]));
    const service = new FileService();
    for (const path of ["image.bin", "latin1.txt"]) {
      const result = await service.read(root, path);
      expect(result).toMatchObject({ binary: true, tooLarge: false });
      expect(result.content).toBeUndefined();
    }
  });

  it("does not load files over the editable limit", async () => {
    const root = await project();
    await writeFile(join(root, "big.txt"), "a".repeat(MAX_EDITABLE_FILE_BYTES + 1));
    const result = await new FileService().read(root, "big.txt");
    expect(result).toMatchObject({ tooLarge: true, binary: false, size: MAX_EDITABLE_FILE_BYTES + 1 });
    expect(result.content).toBeUndefined();
  });

  it("rejects paths outside the worktree, folders, and missing files", async () => {
    const root = await project();
    // Present, so that refusing it is not just a missing file.
    await mkdir(join(root, ".git"));
    await writeFile(join(root, ".git", "config"), "[core]\n");
    const service = new FileService();
    for (const path of ["../outside.txt", "src/../../x", "/etc/passwd", "C:/Windows/win.ini", "src\\app.ts"]) {
      await expect(service.read(root, path)).rejects.toThrow("That file is outside the worktree.");
    }
    await expect(service.read(root, ".git/config")).rejects.toThrow(FileServiceError);
    await expect(service.read(root, "src")).rejects.toThrow("That path is a folder: src");
    await expect(service.read(root, "src/missing.ts")).rejects.toThrow("File not found: src/missing.ts");
  });

  it("refuses symlinks that point outside the worktree", async () => {
    const root = await project();
    const outside = join(root, "..", "secret.txt");
    await writeFile(outside, "secret");
    try {
      await symlink(outside, join(root, "link.txt"), "file");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM") return;
      throw error;
    }
    const service = new FileService();
    await expect(service.read(root, "link.txt")).rejects.toThrow("That file is outside the worktree.");
    await expect(
      service.write(root, { path: "link.txt", content: "x", expectedVersion: "new", overwrite: true }),
    ).rejects.toThrow("That file is outside the worktree.");
    expect(await readFile(outside, "utf8")).toBe("secret");
  });
});

describe("FileService.readData", () => {
  it("returns the bytes of images and PDFs with their type", async () => {
    const root = await project();
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    await writeFile(join(root, "src", "logo.PNG"), png);
    const result = await new FileService().readData(root, "src/logo.PNG");
    expect(result).toMatchObject({ path: "src/logo.PNG", size: png.length, mimeType: "image/png" });
    expect(Buffer.from(result.dataBase64, "base64").equals(png)).toBe(true);
  });

  it("refuses other file types, oversized files, and paths outside the worktree", async () => {
    const root = await project();
    const service = new FileService();
    await expect(service.readData(root, "src/app.ts")).rejects.toThrow("ZLI previews images and PDFs only");
    await writeFile(join(root, "huge.pdf"), Buffer.alloc(MAX_PREVIEW_FILE_BYTES + 1));
    await expect(service.readData(root, "huge.pdf")).rejects.toThrow("too large to preview");
    await expect(service.readData(root, "../outside.png")).rejects.toThrow("That file is outside the worktree.");
  });
});

describe("FileService.readImage", () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
  async function folder(prefix: string): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), prefix));
    directories.push(directory);
    return directory;
  }

  it("reads an image an agent saved by absolute path in the temp folder", async () => {
    const root = await project();
    const temp = await folder("zli-temp-");
    const shot = join(temp, "shots", "3-terminal-style.png");
    await mkdir(join(temp, "shots"));
    await writeFile(shot, png);
    const result = await new FileService().readImage(root, shot, temp);
    expect(result).toMatchObject({ path: shot, size: png.length, mimeType: "image/png" });
  });

  it("refuses images outside the worktree and temp folder, and files that are not images", async () => {
    const root = await project();
    const temp = await folder("zli-temp-");
    const elsewhere = await folder("zli-elsewhere-");
    await writeFile(join(elsewhere, "private.png"), png);
    await writeFile(join(temp, "notes.txt"), "secret");
    const service = new FileService();
    await expect(service.readImage(root, join(elsewhere, "private.png"), temp)).rejects.toThrow(
      "ZLI shows images from the worktree, the temp folder, or Droid's screenshots only.",
    );
    await expect(service.readImage(root, join(temp, "notes.txt"), temp)).rejects.toThrow("ZLI shows image files only");
    await expect(service.readImage(root, "src/logo.png", temp)).rejects.toThrow("Not an absolute path");
  });

  it("reads Droid's screenshots for the usual login and saved ones, and nothing else in their folders", async () => {
    const root = await project();
    const temp = await folder("zli-temp-");
    const data = await folder("zli-data-");
    const userHome = join(data, "home");
    const accountsDir = join(data, "accounts");
    const service = new FileService({ droidHomes: { userHome, accountsDir } });
    for (const home of [userHome, join(accountsDir, "work")]) {
      const factory = join(home, ".factory");
      const shot = join(factory, "temp", "capture", "sidebar", "dark.png");
      await mkdir(join(factory, "temp", "capture", "sidebar"), { recursive: true });
      await writeFile(shot, png);
      expect(await service.readImage(root, shot, temp)).toMatchObject({ path: shot, mimeType: "image/png" });

      for (const outside of [
        join(home, "private.png"),
        join(factory, "private.png"),
        join(factory, "temp", "other.png"),
      ]) {
        await writeFile(outside, png);
        await expect(service.readImage(root, outside, temp)).rejects.toThrow("ZLI shows images from the worktree");
      }
      await writeFile(join(factory, "temp", "capture", "notes.txt"), "secret");
      await expect(service.readImage(root, join(factory, "temp", "capture", "notes.txt"), temp)).rejects.toThrow(
        "ZLI shows image files only",
      );
    }
  });

  it("still reads the usual login's screenshots when no login is saved", async () => {
    const root = await project();
    const temp = await folder("zli-temp-");
    const userHome = await folder("zli-home-");
    const shot = join(userHome, ".factory", "temp", "capture", "dark.png");
    await mkdir(join(userHome, ".factory", "temp", "capture"), { recursive: true });
    await writeFile(shot, png);
    const service = new FileService({ droidHomes: { userHome, accountsDir: join(userHome, "missing") } });
    expect(await service.readImage(root, shot, temp)).toMatchObject({ path: shot });
  });
});

describe("FileService.readVideo", () => {
  async function folder(prefix: string): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), prefix));
    directories.push(directory);
    return directory;
  }

  it("reads a video in parts that join into the file, by relative and absolute path", async () => {
    const root = await project();
    const temp = await folder("zli-temp-");
    const bytes = Buffer.alloc(VIDEO_CHUNK_BYTES + 1_000, 7);
    bytes.writeUInt32BE(0xdeadbeef, VIDEO_CHUNK_BYTES + 10);
    await writeFile(join(root, "demo.MP4"), bytes);
    await writeFile(join(temp, "demo.webm"), bytes);
    const service = new FileService();
    for (const [path, mimeType] of [
      ["demo.MP4", "video/mp4"],
      [join(temp, "demo.webm"), "video/webm"],
    ] as const) {
      const first = await service.readVideo(root, path, 0, temp);
      const second = await service.readVideo(root, path, VIDEO_CHUNK_BYTES, temp);
      expect(first).toMatchObject({ mimeType, size: bytes.length, offset: 0, version: second.version });
      const joined = [first, second].map((part) => Buffer.from(part.dataBase64, "base64"));
      expect(Buffer.concat(joined).equals(bytes)).toBe(true);
      expect((await service.readVideo(root, path, bytes.length, temp)).dataBase64).toBe("");
    }
  });

  it("refuses other folders and files that are not videos", async () => {
    const root = await project();
    const temp = await folder("zli-temp-");
    const elsewhere = await folder("zli-elsewhere-");
    await writeFile(join(elsewhere, "private.mp4"), "x");
    await writeFile(join(temp, "notes.txt"), "secret");
    const service = new FileService();
    const outside = "ZLI plays videos from the worktree";
    await expect(service.readVideo(root, join(elsewhere, "private.mp4"), 0, temp)).rejects.toThrow(outside);
    await expect(service.readVideo(root, relative(root, join(elsewhere, "private.mp4")), 0, temp)).rejects.toThrow(
      outside,
    );
    await expect(service.readVideo(root, join(temp, "notes.txt"), 0, temp)).rejects.toThrow("plays video files only");
    await expect(service.readVideo(root, "gone.mp4", 0, temp)).rejects.toThrow("File not found");
  });
});

describe("FileService.write", () => {
  it("saves with the read version and returns the new version", async () => {
    const root = await project();
    const service = new FileService();
    const read = await service.read(root, "README.md");
    const saved = await service.write(root, {
      path: "README.md",
      content: "# Changed\n",
      expectedVersion: read.version,
    });
    expect(saved).toMatchObject({ status: "saved", path: "README.md", size: 10 });
    if (saved.status !== "saved") throw new Error("expected saved");
    expect(saved.version).not.toBe(read.version);
    expect(await readFile(join(root, "README.md"), "utf8")).toBe("# Changed\n");
    expect((await service.read(root, "README.md")).version).toBe(saved.version);
  });

  it("restores the BOM when asked", async () => {
    const root = await project();
    await writeFile(join(root, "bom.txt"), Buffer.from("\uFEFFold", "utf8"));
    const service = new FileService();
    const read = await service.read(root, "bom.txt");
    await service.write(root, { path: "bom.txt", content: "new", expectedVersion: read.version, bom: read.bom });
    expect(await readFile(join(root, "bom.txt"))).toEqual(Buffer.from("\uFEFFnew", "utf8"));
  });

  it("reports a conflict when the file changed on disk, unless overwriting", async () => {
    const root = await project();
    const service = new FileService();
    const read = await service.read(root, "README.md");
    await writeFile(join(root, "README.md"), "changed elsewhere\n");
    const current = await service.read(root, "README.md");

    const conflict = await service.write(root, { path: "README.md", content: "mine", expectedVersion: read.version });
    expect(conflict).toEqual({ status: "conflict", path: "README.md", version: current.version });
    expect(await readFile(join(root, "README.md"), "utf8")).toBe("changed elsewhere\n");

    const forced = await service.write(root, {
      path: "README.md",
      content: "mine",
      expectedVersion: read.version,
      overwrite: true,
    });
    expect(forced.status).toBe("saved");
    expect(await readFile(join(root, "README.md"), "utf8")).toBe("mine");
  });

  it("creates files only when the version is new", async () => {
    const root = await project();
    const service = new FileService();
    const created = await service.write(root, { path: "src/deep/new.ts", content: "a", expectedVersion: "new" });
    expect(created.status).toBe("saved");
    expect(await readFile(join(root, "src", "deep", "new.ts"), "utf8")).toBe("a");

    const existing = await service.write(root, { path: "src/deep/new.ts", content: "b", expectedVersion: "new" });
    expect(existing).toMatchObject({ status: "conflict" });
    expect(await readFile(join(root, "src", "deep", "new.ts"), "utf8")).toBe("a");

    const read = await service.read(root, "src/deep/new.ts");
    await rm(join(root, "src", "deep", "new.ts"));
    await expect(
      service.write(root, { path: "src/deep/new.ts", content: "c", expectedVersion: read.version }),
    ).resolves.toEqual({ status: "conflict", path: "src/deep/new.ts", version: "new" });
  });

  it("rejects unsafe write paths", async () => {
    const root = await project();
    const service = new FileService();
    await expect(service.write(root, { path: "../x.txt", content: "x", expectedVersion: "new" })).rejects.toThrow(
      "That file is outside the worktree.",
    );
    await expect(service.write(root, { path: "src", content: "x", expectedVersion: "new" })).rejects.toThrow(
      "That path is a folder: src",
    );
  });
});

describe("FileService.search", () => {
  it("finds fixed strings case-insensitively by default", async () => {
    const root = await repository();
    await writeFile(join(root, "notes.txt"), "a.b hello\n");
    const result = await new FileService().search(root, "HELLO");
    expect(result.truncated).toBe(false);
    expect(result.matches).toEqual(
      expect.arrayContaining([
        { path: "README.md", line: 2, column: 1, preview: "Hello World" },
        { path: "src/app.ts", line: 1, column: 26, preview: "export const greeting = 'hello';" },
        { path: "notes.txt", line: 1, column: 5, preview: "a.b hello" },
      ]),
    );
    expect(result.matches).toHaveLength(3);
  });

  it("honors case sensitivity, regex, and option-like queries", async () => {
    const root = await repository();
    await writeFile(join(root, "notes.txt"), "a.b axb --help\n");
    const service = new FileService();
    expect((await service.search(root, "hello", { caseSensitive: true })).matches.map((match) => match.path)).toEqual([
      "src/app.ts",
    ]);
    expect((await service.search(root, "a.b")).matches).toEqual([
      { path: "notes.txt", line: 1, column: 1, preview: "a.b axb --help" },
    ]);
    expect((await service.search(root, "a.b axb", { regex: true })).matches).toHaveLength(1);
    expect((await service.search(root, "ax?b$|--h", { regex: true })).matches).toHaveLength(1);
    expect((await service.search(root, "--help")).matches).toHaveLength(1);
    await expect(service.search(root, "(", { regex: true })).rejects.toThrow(/Invalid search pattern/u);
  });

  it("returns no matches without failing", async () => {
    const root = await repository();
    expect(await new FileService().search(root, "definitely-not-here")).toEqual({ matches: [], truncated: false });
  });

  it("stops at the result limit", async () => {
    const root = await repository();
    await writeFile(join(root, "many.txt"), "needle\n".repeat(50));
    const service = new FileService();
    const limited = await service.search(root, "needle", { maxResults: 10 });
    expect(limited.matches).toHaveLength(10);
    expect(limited.truncated).toBe(true);
    const exact = await service.search(root, "needle", { maxResults: 50 });
    expect(exact).toMatchObject({ truncated: false });
    expect(exact.matches).toHaveLength(50);
  });

  it("trims long lines around the match", async () => {
    const root = await repository();
    await writeFile(join(root, "long.txt"), `${"x".repeat(1_000)}target${"y".repeat(1_000)}\n`);
    const [match] = (await new FileService().search(root, "target")).matches;
    expect(match?.column).toBe(1_001);
    expect(match?.preview).toContain("target");
    expect(match?.preview.length).toBeLessThanOrEqual(202);
  });
});

describe("FileService line counts", () => {
  it("counts a changed file again after another edit, and not files that stopped changing", async () => {
    const root = await repository();
    const service = new FileService();
    const counts = async () => (await service.list(root)).files.filter((file) => file.status === "modified");
    await writeFile(join(root, "README.md"), "# Demo\nHello World\nmore\n");
    const first = [{ path: "README.md", status: "modified", additions: 1, deletions: 0 }];
    expect(await counts()).toEqual(first);
    expect(await counts()).toEqual(first);
    // As many bytes as before, so only the time on disk tells.
    await writeFile(join(root, "README.md"), "# Demo\nHello World\na\nb\n\n");
    expect(await counts()).toEqual([{ path: "README.md", status: "modified", additions: 3, deletions: 0 }]);
    // Attributes decide what counts as text without touching the file itself.
    await writeFile(join(root, ".gitattributes"), "*.md binary\n");
    expect(await counts()).toEqual([{ path: "README.md", status: "modified" }]);
    await rm(join(root, ".gitattributes"));
    await writeFile(join(root, "README.md"), "# Demo\nHello World\n");
    expect(await counts()).toEqual([]);
  });
});

describe("FileService polling", () => {
  it("leaves the index lock alone, even for a branch without commits", async () => {
    const directory = await mkdtemp(join(tmpdir(), "zli-files-unborn-"));
    directories.push(directory);
    const git = new GitProcess();
    await git.run(["init", "-q"], { cwd: directory });
    await writeFile(join(directory, "a.txt"), "a\n");
    await git.run(["add", "a.txt"], { cwd: directory });
    // A stale time on disk is what makes git want to write the index back.
    await utimes(join(directory, "a.txt"), 1, 1);
    const before = await readFile(join(directory, ".git", "index"));
    await new FileService().list(directory);
    expect((await readFile(join(directory, ".git", "index"))).equals(before)).toBe(true);
  });

  it("leaves the index lock alone while counting and diffing, when only a file's time changed", async () => {
    const root = await repository();
    const index = () => readFile(join(root, ".git", "index"));
    const git = new GitProcess();
    await writeFile(join(root, "logo.png"), Buffer.from([0, 1, 2]));
    await git.run(["add", "logo.png"], { cwd: root });
    await git.run(["commit", "-q", "-m", "logo"], { cwd: root });
    await utimes(join(root, "logo.png"), 1, 1);
    await writeFile(join(root, "README.md"), "# Changed\n");
    await utimes(join(root, "src", "app.ts"), 1, 1);
    const before = await index();
    const service = new FileService();
    expect((await service.list(root)).files.filter((file) => file.status)).toMatchObject([{ path: "README.md" }]);
    expect((await service.diff(root, "src/app.ts")).patch).toBe("");
    expect((await service.diff(root, "README.md")).patch).toContain("+# Changed");
    const review = new ReviewService(git);
    const input = {
      worktreeId: WorktreeId.parse("00000000-0000-4000-8000-000000000001"),
      worktreePath: root,
      repositoryPath: root,
      branch: "main",
      baseRef: "HEAD",
    };
    const { files } = await review.diff({ ...input, path: "README.md" });
    expect(files.map((file) => file.path)).toEqual(["README.md"]);
    expect((await index()).equals(before)).toBe(true);
  });
});

describe("parseStatus", () => {
  it("reads porcelain v2 entries below the worktree folder", () => {
    const sha = "0".repeat(40);
    const { statuses, folders, tracked } = parseStatus(
      [
        `1 .M N... 100644 100644 100644 ${sha} ${sha} app/a b.ts`,
        `1 A. N... 000000 100644 100644 ${sha} ${sha} app/ü.ts`,
        `1 .D N... 100644 100644 000000 ${sha} ${sha} app/gone.ts`,
        `u UU N... 100644 100644 100644 100644 ${sha} ${sha} ${sha} app/both.ts`,
        "? app/new file.ts",
        "? app/nested/",
        `1 .M N... 100644 100644 100644 ${sha} ${sha} other/a.ts`,
      ],
      "app/",
    );
    expect(Object.fromEntries(statuses)).toEqual({
      "a b.ts": "modified",
      "ü.ts": "added",
      "gone.ts": "deleted",
      "both.ts": "conflicted",
      "new file.ts": "untracked",
    });
    expect(folders).toEqual(["nested/"]);
    expect([...tracked.keys()]).toEqual(["a b.ts", "ü.ts", "gone.ts", "both.ts"]);
  });
});

describe("cursorVisible", () => {
  const links = it.skipIf(process.platform === "win32");

  links("refuses the hidden file a link, a casing, or a new rule leads to, and ZLI's own files", async () => {
    const root = await repository();
    await writeFile(join(root, ".cursorignore"), "secret/\n");
    await mkdir(join(root, "secret"));
    await writeFile(join(root, "secret", "key.txt"), "hush");
    await symlink("secret/key.txt", join(root, "file-link"));
    await symlink("secret", join(root, "folder-link"));
    await mkdir(join(root, "data"));
    await writeFile(join(root, "data", "secrets-key.bin"), "key");
    const files = new FileService({ privateDir: join(root, "data") });
    const refused = [
      "secret/key.txt",
      "SECRET/Key.txt",
      "file-link",
      "folder-link/key.txt",
      "data/secrets-key.bin",
      "",
    ];
    expect(await files.cursorVisible(root, [...refused, "src/app.ts"])).toEqual([
      ...refused.map(() => undefined),
      "src/app.ts",
    ]);

    await writeFile(join(root, ".cursorignore"), "secret/\nsrc/\n");
    expect(await files.cursorVisible(root, ["src/app.ts"])).toEqual([undefined]);
  });

  it("refuses files a rule may cover where Git cannot read it: in a nested repository or a plain folder", async () => {
    const root = await repository();
    await mkdir(join(root, "nested"));
    await new GitProcess().run(["init", "-q"], { cwd: join(root, "nested") });
    await writeFile(join(root, "nested", "a.txt"), "a");
    const files = new FileService();
    expect(await files.cursorVisible(root, ["nested/a.txt"])).toEqual(["nested/a.txt"]);
    await writeFile(join(root, ".cursorignore"), "*.key\n");
    expect(await files.cursorVisible(root, ["nested/a.txt", "README.md"])).toEqual([undefined, "README.md"]);

    const plain = await plainFolder();
    await writeFile(join(plain, "src", ".cursorignore"), "x\n");
    await writeFile(join(plain, "src", "b.txt"), "b");
    await writeFile(join(plain, "top.txt"), "t");
    expect(await files.cursorVisible(plain, ["src/b.txt", "top.txt"])).toEqual([undefined, "top.txt"]);
    expect(await files.cursorFiles(plain)).toEqual(["index.html", "top.txt"]);
  });

  links("refuses files whose rules are a link, and a tracked file whose casing changed", async () => {
    const root = await repository();
    await writeFile(join(root, "rules"), "app.ts\n");
    await symlink("../rules", join(root, "src", ".cursorignore"));
    const files = new FileService();
    expect(await files.cursorVisible(root, ["src/app.ts", "README.md"])).toEqual([undefined, "README.md"]);
    expect(await files.cursorFiles(root)).toEqual([".gitignore", "README.md", "rules"]);

    await rm(join(root, "src", ".cursorignore"));
    await writeFile(join(root, ".cursorignore"), "README.md\n");
    await rename(join(root, "README.md"), join(root, "moved"));
    await rename(join(root, "moved"), join(root, "readme.md"));
    expect(await files.cursorVisible(root, ["readme.md", "src/app.ts"])).toEqual([undefined, "src/app.ts"]);
  });
});
