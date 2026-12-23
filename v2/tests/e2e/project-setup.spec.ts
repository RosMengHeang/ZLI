import { access, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, type Page, test } from "@playwright/test";

import {
  closeDesktop,
  createGitFixture,
  type DesktopFixture,
  git,
  launchDesktop,
  openCreateWorktree,
  waitForWorktreeReady,
  worktreeFolderOf,
} from "./desktop-fixtures.js";

async function createWorktree(page: Page, branch: string) {
  await openCreateWorktree(page);
  const dialog = page.getByRole("dialog", { name: "Create worktree" });
  await dialog.getByLabel("Branch").fill(branch);
  await dialog.getByRole("button", { name: "Create worktree" }).click();
  // A worktree without a chat shows in the sidebar only while it needs the person, as its setup does here.
  return page.locator(".worktree-row", { hasText: branch });
}

test("copies zli.json files and runs setup only after the person trusts it", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  const { root, repo } = await createGitFixture();
  await writeFile(join(repo, ".gitignore"), ".env\n", "utf8");
  await git(repo, ["add", ".gitignore"]);
  await git(repo, ["commit", "-m", "ignore env"]);
  await writeFile(join(repo, ".env"), "API_KEY=from-main\n", "utf8");
  await writeFile(
    join(repo, "zli.json"),
    JSON.stringify({ version: 1, worktree: { copy: [".env"], setup: ["echo setup-ran > setup-done.txt"] } }),
    "utf8",
  );
  let fixture: DesktopFixture | undefined;
  try {
    fixture = await launchDesktop(repo, root);
    const page = fixture.page;

    const first = await createWorktree(page, "setup-first");
    const approval = page.getByRole("dialog", { name: "Approve setup commands" });
    await expect(approval).toBeVisible({ timeout: 30_000 });
    await expect(approval.getByRole("list", { name: "Setup commands" })).toHaveText("echo setup-ran > setup-done.txt");
    await expect(approval).toContainText("Copied from the main checkout: .env.");
    await expect(first).toContainText("Needs approval");
    const firstPath = await worktreeFolderOf(page, "setup-first");
    await expect(access(join(firstPath, "setup-done.txt"))).rejects.toThrow();

    await approval.getByRole("button", { name: "Always run for this project" }).click();
    await expect(approval).toHaveCount(0);
    await waitForWorktreeReady(page, "setup-first");
    await expect.poll(() => readFile(join(firstPath, "setup-done.txt"), "utf8").catch(() => "")).toContain("setup-ran");
    await expect(readFile(join(firstPath, ".env"), "utf8")).resolves.toBe("API_KEY=from-main\n");
    const setupTerminal = await page.evaluate(async () => {
      const projection = await window.zli?.runtime.getProjection();
      return projection?.terminals.find((terminal) => terminal.title === "Setup")?.status;
    });
    expect(setupTerminal).toBe("exited");

    // The same commands are trusted now, so the next worktree runs them without asking.
    await createWorktree(page, "setup-second");
    await waitForWorktreeReady(page, "setup-second");
    await expect(page.getByRole("dialog", { name: "Approve setup commands" })).toHaveCount(0);
    const secondPath = await worktreeFolderOf(page, "setup-second");
    await expect
      .poll(() => readFile(join(secondPath, "setup-done.txt"), "utf8").catch(() => ""))
      .toContain("setup-ran");

    // A broken zli.json never blocks the worktree; it is reported instead.
    await writeFile(join(repo, "zli.json"), JSON.stringify({ version: 1, worktree: { copy: ["../outside"] } }), "utf8");
    const third = await createWorktree(page, "setup-third");
    await expect(third).toContainText("zli.json error", { timeout: 30_000 });
    await expect(page.getByRole("alert")).toContainText("worktree.copy.0");
    await expect(access(join(await worktreeFolderOf(page, "setup-third"), ".env"))).rejects.toThrow();
  } finally {
    if (fixture) await closeDesktop(fixture);
  }
});

test("pauses queued setup failure, retries from failed step without rerunning step 1, and supports continue anyway", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  const { root, repo } = await createGitFixture();
  const step1Cmd = process.platform === "win32" ? "echo step1 >> step1.log" : "printf 'step1\\n' >> step1.log";
  const step2Cmd =
    process.platform === "win32"
      ? "if exist allow-step2.txt (echo ok > step2.txt) else (exit /b 3)"
      : "test -f allow-step2.txt && echo ok > step2.txt || exit 3";
  await writeFile(
    join(repo, "zli.json"),
    JSON.stringify({ version: 1, worktree: { setup: [step1Cmd, step2Cmd] } }),
    "utf8",
  );
  let fixture: DesktopFixture | undefined;
  try {
    fixture = await launchDesktop(repo, root);
    const page = fixture.page;

    const first = await createWorktree(page, "setup-retry");
    const approval = page.getByRole("dialog", { name: "Approve setup commands" });
    await expect(approval).toBeVisible({ timeout: 30_000 });
    await approval.getByRole("button", { name: "Always run for this project" }).click();
    await expect(approval).toHaveCount(0);

    await expect(first).toContainText("Setup failed", { timeout: 30_000 });
    const retryBtn = page.getByRole("button", { name: "Retry setup", exact: true });
    const outputBtn = page.getByRole("button", { name: "Setup output", exact: true });
    const continueBtn = page.getByRole("button", { name: "Continue anyway", exact: true });
    await expect(retryBtn).toBeVisible();
    await expect(outputBtn).toBeVisible();
    await expect(continueBtn).toBeVisible();

    const firstPath = await worktreeFolderOf(page, "setup-retry");
    const beforeRetryLines = (await readFile(join(firstPath, "step1.log"), "utf8")).trim().split(/\r?\n/u);
    expect(beforeRetryLines).toHaveLength(1);

    // Fix step 2's precondition and click Retry setup; step 1 must not rerun.
    await writeFile(join(firstPath, "allow-step2.txt"), "ok\n", "utf8");
    await retryBtn.click();
    await expect.poll(() => readFile(join(firstPath, "step2.txt"), "utf8").catch(() => "")).toContain("ok");
    const afterRetryLines = (await readFile(join(firstPath, "step1.log"), "utf8")).trim().split(/\r?\n/u);
    expect(afterRetryLines).toHaveLength(1);

    // Second worktree fails step 2; clicking Continue anyway clears the failure block.
    const second = await createWorktree(page, "setup-continue");
    await expect(second).toContainText("Setup failed", { timeout: 30_000 });
    await page.getByRole("button", { name: "Continue anyway", exact: true }).click();
    await expect
      .poll(async () =>
        page.evaluate(async () => {
          const projection = await window.zli?.runtime.getProjection();
          const wt = projection?.worktrees.find((entry) => entry.branch === "setup-continue");
          return projection?.worktreeSetups?.find((entry) => entry.worktreeId === wt?.worktreeId)?.continued ?? false;
        }),
      )
      .toBe(true);
  } finally {
    if (fixture) await closeDesktop(fixture);
  }
});
