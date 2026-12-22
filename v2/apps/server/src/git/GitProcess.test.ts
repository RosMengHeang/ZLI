import { describe, expect, it, vi } from "vitest";

import { GitProcess } from "./GitProcess.js";

describe("GitProcess", () => {
  it("passes git arguments as an array and captures bounded output", async () => {
    const execute = vi.fn(async (args: readonly string[]) => ({
      code: 0,
      stdout: args.join(" "),
      stderr: "",
    }));
    const git = new GitProcess({ execute, maxOutputBytes: 8 });

    const result = await git.run(["status", "--short"], { cwd: "C:\\repo" });

    expect(execute).toHaveBeenCalledWith(["status", "--short"], expect.objectContaining({ cwd: "C:\\repo" }));
    expect(result.stdout).toBe("status -");
  });

  it("maps non-zero exit codes to a typed error with bounded stderr", async () => {
    const git = new GitProcess({
      execute: async () => ({ code: 128, stdout: "", stderr: "fatal: repository not found" }),
      maxOutputBytes: 11,
    });

    await expect(git.run(["status"], { cwd: "C:\\missing" })).rejects.toMatchObject({
      name: "GitProcessError",
      code: 128,
      stderr: "fatal: repo",
      message: expect.stringContaining("fatal: repo"),
    });
  });

  it("forwards cancellation to the underlying executor", async () => {
    const controller = new AbortController();
    const execute = vi.fn(async (_args: readonly string[], options: { signal?: AbortSignal }) => {
      expect(options.signal).toBe(controller.signal);
      return { code: 0, stdout: "", stderr: "" };
    });
    const git = new GitProcess({ execute });

    await git.run(["status"], { cwd: "C:\\repo", signal: controller.signal });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("writes input to git, and closes it when there is none", async () => {
    const git = new GitProcess();
    const args = ["hash-object", "--stdin"];
    expect((await git.run(args, { cwd: process.cwd(), input: "é\n" })).stdout.trim()).toBe(
      "c6003325155f475bd7c87731607525dce73be9cf",
    );
    // The hash of no bytes at all.
    expect((await git.run(args, { cwd: process.cwd() })).stdout.trim()).toBe(
      "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391",
    );
  });

  it("lets one call ask for more output than the default", async () => {
    const git = new GitProcess({
      execute: async () => ({ code: 0, stdout: "0123456789", stderr: "" }),
      maxOutputBytes: 4,
    });

    expect((await git.run(["status"], { cwd: "C:\\repo" })).stdout).toBe("0123");
    expect((await git.run(["status"], { cwd: "C:\\repo", maxOutputBytes: 100 })).stdout).toBe("0123456789");
  });
});
