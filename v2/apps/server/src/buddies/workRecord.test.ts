import type { ThreadActivityProjection, ThreadCheckpoint } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { proofLine, workRecord } from "./workRecord.js";

let at = 0;
const step = (kind: string, extra: object = {}) => {
  at += 1;
  return {
    activityId: `s${at}`,
    threadId: "t",
    kind,
    title: kind,
    status: "completed",
    startedAt: new Date(at * 1_000).toISOString(),
    ...extra,
  } as ThreadActivityProjection;
};
const edit = (...files: string[]) => step("file-edit", { files });
const run = (command: string, extra: object = {}) => step("command", { command, detail: "ok", ...extra });
const saved = (paths: string[]) =>
  ({
    threadId: "t",
    turnId: "1",
    files: paths.map((path) => ({ path })),
    additions: 4,
    deletions: 1,
  }) as unknown as ThreadCheckpoint;

describe("workRecord", () => {
  it("asks for no proof when nothing changed", () => {
    expect(workRecord([run("git log")], [])).toMatchObject({ files: [], proof: "none-needed" });
  });

  it("wants a check that passed after the last edit", () => {
    expect(workRecord([edit("a.ts")], []).proof).toBe("missing");
    expect(workRecord([run("pnpm test"), edit("a.ts")], []).proof).toBe("missing");
    expect(workRecord([edit("a.ts"), run("git status")], []).proof).toBe("missing");
    expect(workRecord([edit("a.ts"), run("pnpm test")], []).proof).toBe("passed");
  });

  it("fails when the last run of any check failed", () => {
    const steps = [edit("a.ts"), run("pnpm lint"), run("pnpm test", { status: "failed", detail: "1 failed" })];
    expect(workRecord(steps, [])).toMatchObject({ proof: "failed" });
    expect(workRecord([...steps, run("pnpm test")], []).proof).toBe("passed");
  });

  it("counts no run that was left in the background or has not ended", () => {
    expect(workRecord([edit("a.ts"), run("pnpm test", { background: true })], []).proof).toBe("missing");
    expect(workRecord([edit("a.ts"), run("pnpm test", { status: "running" })], []).proof).toBe("missing");
  });

  it("keeps the end of a passed check's output, since a pipe can hide a failure", () => {
    const detail = `${"x".repeat(900)}\n3 failed`;
    const { checks } = workRecord([edit("a.ts"), run("pnpm test | tail -5", { detail })], []);
    expect(checks[0]?.output).toMatch(/3 failed$/u);
    expect(checks[0]?.output?.length).toBeLessThanOrEqual(600);
  });

  it("puts steps in the order they ran, across a chat's threads", () => {
    const first = edit("a.ts");
    const check = run("pnpm test");
    expect(workRecord([check, first], []).proof).toBe("passed");
  });

  it("knows of files a command changed from the saved turns", () => {
    const record = workRecord([run("node codemod.js")], [saved(["a.ts", "b.ts"])]);
    expect(record).toMatchObject({ files: ["a.ts", "b.ts"], added: 4, removed: 1, proof: "missing" });
    // Nothing says when the command changed them, so any check may have come before.
    expect(workRecord([run("pnpm test"), run("node codemod.js")], [saved(["a.ts"])]).proof).toBe("passed");
  });

  it("does not count a check from a turn before the last one that changed files", () => {
    const steps = [
      step("file-edit", { files: ["a.ts"], turnId: "1" }),
      run("pnpm test", { turnId: "1" }),
      run("sed -i s/a/b/ b.ts", { turnId: "2" }),
    ];
    const second = { ...saved(["b.ts"]), turnId: "2" };
    expect(workRecord(steps, [saved(["a.ts"]), second]).proof).toBe("missing");
    expect(workRecord([...steps, run("pnpm test", { turnId: "2" })], [saved(["a.ts"]), second]).proof).toBe("passed");
  });

  it("takes reading a test, or making a build folder, for no check", () => {
    for (const command of [
      "cat src/login.test.ts",
      "grep -rn login tests/",
      "cd app && ls test",
      "mkdir build",
      "git checkout test",
      "bash -lc 'cat src/login.test.ts'",
    ])
      expect(workRecord([edit("a.ts"), run(command)], []).proof, command).toBe("missing");
    expect(workRecord([edit("a.ts"), run("grep x tests/", { status: "failed" })], []).proof).toBe("missing");
    for (const command of ["cd app && pnpm test", "bash -lc 'pnpm test | tail -5'", "git status; pnpm lint"])
      expect(workRecord([edit("a.ts"), run(command)], []).proof, command).toBe("passed");
  });

  it("goes by what a check printed when the shell reports on another command", () => {
    const proof = (command: string, detail: string) => workRecord([edit("a.ts"), run(command, { detail })], []).proof;
    const hidden = "cat package.json; node --test 2>&1 | tail -20; echo done; grep -c help CONTACT.md";
    expect(proof(hidden, "\u2139 pass 0\n\u2139 fail 1\ndone\n1")).toBe("failed");
    expect(proof(hidden, "\u2139 pass 3\n\u2139 fail 0\ndone\n1")).toBe("passed");
    expect(proof(hidden, "done\n1")).toBe("missing");
    expect(proof("pnpm test | tail -5", "Tests  2 failed | 9 passed (11)")).toBe("failed");
    expect(proof("pnpm test || true", "Test Files  1 failed (1)")).toBe("failed");
    expect(proof("npx tsc | head", "src/a.ts(3,1): error TS2304: Cannot find name")).toBe("failed");
    expect(proof("pnpm lint; pnpm test", "Found 2 errors.\n12 passed")).toBe("failed");
    expect(proof("pnpm lint; pnpm test", "12 passed")).toBe("passed");
    // The shell stops at the first command that fails, so its word is enough.
    expect(proof("pnpm test && echo done", "done")).toBe("passed");
  });

  it("says the proof in a few words", () => {
    const record = workRecord([edit("a.ts", "b.ts"), run("pnpm test"), run("pnpm lint")], [saved(["a.ts", "b.ts"])]);
    expect(proofLine(record)).toBe("pnpm test and pnpm lint passed, 2 files changed.");
    expect(proofLine(workRecord([edit("a.ts"), run("pnpm test")], []))).toBe("pnpm test passed, 1 file changed.");
    expect(proofLine(workRecord([], []))).toBe("");
  });

  it("names a check without the folder it ran in or what caught its output", () => {
    const line = (command: string) => proofLine(workRecord([edit("a.ts"), run(command)], []));
    expect(line('cd "C:/work/a folder" && node --test 2>&1 | tail -20')).toBe("node --test passed, 1 file changed.");
    expect(line("cat package.json; node --test 2>&1 | tail; grep ok a.ts")).toBe("node --test passed, 1 file changed.");
    expect(line("cd /work/app; pnpm test > out.txt")).toBe("pnpm test passed, 1 file changed.");
    expect(line("pnpm lint || pnpm test")).toBe("pnpm lint || pnpm test passed, 1 file changed.");
  });
});
