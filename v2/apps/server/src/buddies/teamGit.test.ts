import { describe, expect, it } from "vitest";

import { type GitProcess, GitProcessError } from "../git/GitProcess.js";
import { TeamGit } from "./teamGit.js";

const LOCKED =
  "fatal: Unable to create 'C:/repo/.git/worktrees/team/index.lock': File exists.\n\nAnother git process seems to be running in this repository";

/** A git that fails each command in `lockedFor` with a held index.lock that many times, then succeeds. */
function fakeGit(lockedFor: Record<string, number>, stdout: Record<string, string> = {}) {
  const calls: string[] = [];
  const git = {
    run: async (args: readonly string[]) => {
      const command = args.filter((arg) => !arg.startsWith("user.") && arg !== "-c").join(" ");
      calls.push(command);
      const name = args.find((arg) => !arg.startsWith("-") && !arg.startsWith("user.")) ?? "";
      if ((lockedFor[name] ?? 0) > 0) {
        lockedFor[name] = (lockedFor[name] ?? 0) - 1;
        throw new GitProcessError(`git ${name} failed`, 128, args, "", LOCKED);
      }
      return { stdout: stdout[name] ?? "", stderr: "" };
    },
  } as unknown as GitProcess;
  return { git, calls };
}

describe("TeamGit", () => {
  it("merges once another git process lets go of the index", async () => {
    const { git, calls } = fakeGit({ merge: 2 });
    const outcome = await new TeamGit(git, { lockRetryMs: 1 }).merge("C:/repo", "builder/x", "Merge task");
    expect(outcome).toEqual({ kind: "merged" });
    expect(calls.filter((call) => call.startsWith("merge --no-ff"))).toHaveLength(3);
  });

  it("reports a lock that is never let go, without retrying forever", async () => {
    const { git } = fakeGit({ merge: 100 });
    const outcome = await new TeamGit(git, { lockRetryMs: 1 }).merge("C:/repo", "builder/x", "Merge task");
    expect(outcome).toMatchObject({ kind: "failed", message: expect.stringContaining("index.lock") });
  });

  it("does not retry a merge that failed for another reason", async () => {
    const calls: string[] = [];
    const git = {
      run: async (args: readonly string[]) => {
        calls.push(args.join(" "));
        if (args[0] === "merge" && args[1] === "--no-ff") {
          throw new GitProcessError("git merge failed", 1, args, "", "merge: builder/x - not something we can merge");
        }
        return { stdout: "", stderr: "" };
      },
    } as unknown as GitProcess;
    const outcome = await new TeamGit(git, { lockRetryMs: 1 }).merge("C:/repo", "builder/x", "Merge task");
    expect(outcome).toMatchObject({ kind: "failed" });
    expect(calls.filter((call) => call.startsWith("merge --no-ff"))).toHaveLength(1);
  });

  it("commits a job's leftovers once the index is free", async () => {
    const { git, calls } = fakeGit({ add: 1, commit: 1 }, { status: " M shared.txt\n" });
    await new TeamGit(git, { lockRetryMs: 1 }).commitLeftovers("C:/repo", "Leftovers");
    expect(calls.filter((call) => call === "add -A")).toHaveLength(2);
    expect(calls.filter((call) => call.startsWith("commit"))).toHaveLength(2);
  });
});
