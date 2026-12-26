import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { videoUrl } from "@zli-v2/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { parseRange, videoResponse } from "./videoResponse.js";

let folder: string;
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "zli-video-"));
  await mkdir(join(folder, "repo", "final"), { recursive: true });
  await mkdir(join(folder, "temp"));
  await writeFile(join(folder, "repo", "final", "1 Cloud - all.mp4"), "0123456789");
  await writeFile(join(folder, "repo", "notes.txt"), "text");
  await writeFile(join(folder, "temp", "clip.webm"), "temp");
  await writeFile(join(folder, "secret.mp4"), "secret");
});
afterEach(() => rm(folder, { recursive: true, force: true }));

const droidHomes = () => ({ userHome: join(folder, "home"), accountsDir: join(folder, "accounts") });

const ask = (path: string, range?: string, worktree = "w1") =>
  videoResponse(
    new Request(videoUrl(worktree, path), range ? { headers: { range } } : {}),
    (id) => (id === "w1" ? join(folder, "repo") : undefined),
    droidHomes(),
    join(folder, "temp"),
  );

describe("videoResponse", () => {
  it("streams a whole video and the part a seek asks for", async () => {
    const whole = await ask("final/1 Cloud - all.mp4");
    expect(whole?.status).toBe(200);
    expect(whole?.headers.get("content-type")).toBe("video/mp4");
    expect(await whole?.text()).toBe("0123456789");

    const part = await ask("final/1 Cloud - all.mp4", "bytes=4-6");
    expect(part?.status).toBe(206);
    expect(part?.headers.get("content-range")).toBe("bytes 4-6/10");
    expect(await part?.text()).toBe("456");
    expect((await ask("final/1 Cloud - all.mp4", "bytes=10-"))?.status).toBe(416);
  });

  it("reads absolute paths in the worktree and temp folder, and nothing else", async () => {
    expect(await (await ask(join(folder, "repo", "final", "1 Cloud - all.mp4")))?.text()).toBe("0123456789");
    expect(await (await ask(join(folder, "temp", "clip.webm")))?.text()).toBe("temp");
    for (const path of ["../secret.mp4", join(folder, "secret.mp4"), "notes.txt", "missing.mp4", "final"]) {
      expect((await ask(path))?.status, path).toBe(404);
    }
    expect((await ask("final/1 Cloud - all.mp4", undefined, "other"))?.status).toBe(404);
  });

  it("leaves other addresses to the app", async () => {
    expect(await videoResponse(new Request("zli-v2://app/index.html"), () => folder, droidHomes())).toBeUndefined();
  });

  it("plays Droid's recordings for the usual login and saved ones, and nothing else in their folders", async () => {
    for (const home of [join(folder, "home"), join(folder, "accounts", "work")]) {
      const temp = join(home, ".factory", "temp");
      await mkdir(join(temp, "capture", "demo"), { recursive: true });
      await writeFile(join(temp, "capture", "demo", "demo.mp4"), "demo");
      await writeFile(join(temp, "capture", "notes.txt"), "secret");
      await writeFile(join(temp, "other.mp4"), "secret");
      expect(await (await ask(join(temp, "capture", "demo", "demo.mp4")))?.text()).toBe("demo");
      for (const path of [join(temp, "other.mp4"), join(temp, "capture", "notes.txt")]) {
        expect((await ask(path))?.status, path).toBe(404);
      }
    }
  });

  it("reads open and suffix ranges", () => {
    expect(parseRange("bytes=2-", 10)).toEqual({ start: 2, end: 9 });
    expect(parseRange("bytes=-3", 10)).toEqual({ start: 7, end: 9 });
    expect(parseRange("bytes=0-99", 10)).toEqual({ start: 0, end: 9 });
    expect(parseRange("bytes=-0", 10)).toBeUndefined();
    expect(parseRange("items=0-1", 10)).toBeUndefined();
  });
});
