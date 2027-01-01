import { rm } from "node:fs/promises";

import { expect, type Page, test } from "@playwright/test";
import {
  closeApp,
  closeDesktop,
  createGitFixture,
  type DesktopFixture,
  launchDesktop,
  openNewAgentOptions,
  sendChatMessage,
  stopDesktopDaemon,
} from "./desktop-fixtures.js";

const GOAL = "Build and test a settings page";

/** The team's jobs and worktrees as the runtime holds them, to check nothing was started twice. */
async function teamWork(page: Page) {
  return page.evaluate(async () => {
    const state = await window.zli?.runtime.getProjection();
    const goal = state?.goals?.find((entry) => entry.team);
    const jobs = (state?.tasks ?? []).filter(
      (task) => task.origin.goalId === goal?.goalId && task.origin.kind !== "goal",
    );
    return {
      jobs: jobs.map((task) => task.taskId).sort(),
      worktrees: (state?.worktrees ?? []).filter((worktree) => worktree.kind !== "checkout").length,
    };
  });
}

async function openBoard(page: Page) {
  const board = page.getByRole("dialog", { name: "Team progress" });
  // Starting a team opens its board by itself, so give that a moment before opening it by hand.
  const opened = await board
    .waitFor({ timeout: 3_000 })
    .then(() => true)
    .catch(() => false);
  if (!opened) await page.getByRole("button", { name: /Team · .*Build and test/u }).click();
  await expect(board).toContainText(GOAL);
  return board;
}

test("runs an approved team plan with limits, records evidence, survives a restart, and keeps a lost merge from landing", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  test.setTimeout(300_000);
  const { root, repo } = await createGitFixture();
  let fixture: DesktopFixture | undefined = await launchDesktop(repo, root);
  try {
    let { page } = fixture;
    await expect(page.locator(".project-label")).toContainText("repo");
    await page.getByRole("button", { name: "Settings" }).click();
    const settings = page.getByRole("dialog", { name: "Settings" });
    await settings.getByRole("tab", { name: "Agents", exact: true }).click();
    const team = settings.getByRole("group", { name: "Delegation", exact: true }).getByRole("button", { name: "Team" });
    await team.click();
    // The next step reads the saved team settings and sends them back, so an unsaved pick would be undone.
    await expect(team).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.press("Escape");
    // The mock agent cannot hand in a review verdict, so this team merges without review rounds.
    const rounds = await page.evaluate(async () => {
      const state = await window.zli?.runtime.getProjection();
      const team = state?.buddySettings?.team ?? { autoStart: false, maxParallel: 4, reviewRounds: 1 };
      return window.zli?.runtime.dispatch({
        protocolVersion: 1,
        commandId: crypto.randomUUID(),
        command: { type: "buddies.team", team: { ...team, reviewRounds: 0 } },
      });
    });
    expect(rounds?.accepted).toBe(true);

    await openNewAgentOptions(page);
    const dialog = page.getByRole("dialog", { name: "New agent" });
    await dialog.getByText("Codex", { exact: true }).click();
    await dialog.getByText("Chat", { exact: true }).click();
    await dialog.getByRole("button", { name: "Start agent" }).click();
    await page.getByRole("button", { name: "Use chat instead" }).click();
    await page.getByRole("button", { name: "Add", exact: true }).last().click();
    await page.getByRole("menuitem", { name: /Plan with a team/u }).click();
    await sendChatMessage(page, GOAL);
    let board = await openBoard(page);

    // The lead's plan, as the mock agent cannot write one: two parts side by side that touch the same file, and
    // tests that wait for the backend. The bracketed words tell the mock agent what to do in each job.
    const submitted = await page.evaluate(async () => {
      const state = await window.zli?.runtime.getProjection();
      const goal = state?.goals?.find((entry) => entry.sourceThreadId);
      if (!goal) throw new Error("No team for this chat");
      return window.zli?.runtime.dispatch({
        protocolVersion: 1,
        commandId: crypto.randomUUID(),
        command: {
          type: "goal.plan.submit",
          goalId: goal.goalId,
          plan: [
            { planTaskId: crypto.randomUUID(), title: "Backend [write shared.txt] [tests-pass]" },
            { planTaskId: crypto.randomUUID(), title: "Frontend [write shared.txt] [tests-fail]" },
            { planTaskId: crypto.randomUUID(), title: "Tests [usage]" },
          ],
        },
      });
    });
    expect(submitted?.accepted).toBe(true);

    // The person checks the plan: Tests waits for Backend and may spend one cent.
    await expect(board).toContainText("Go starts 3 of 3 tasks now");
    await board.getByRole("checkbox", { name: "Backend [write shared.txt] [tests-pass]" }).last().check();
    await board.getByLabel("Spending limit for task 3").fill("0.01");
    await expect(board).toContainText("A limit holds only for agents that report what they spend");
    await board.getByRole("button", { name: "Go", exact: true }).click();

    // Both side-by-side tasks wrote shared.txt on their own branches: the board says so before any merge.
    await expect(board.getByRole("note", { name: "Files changed by more than one task" })).toContainText("shared.txt", {
      timeout: 60_000,
    });
    // The frontend's failing test run was recorded even though the agent never mentioned it.
    const frontend = board.locator(".team-task", { hasText: "Frontend" });
    await expect(frontend).toContainText("Done", { timeout: 60_000 });
    await frontend.locator("summary").click();
    await expect(frontend.locator(".team-evidence")).toContainText("npm test");
    await expect(frontend.locator(".team-evidence")).toContainText("Failed (not mentioned by the agent)");

    // Tests ran once Backend was done, reported $0.042, and was stopped at its one-cent limit.
    const tests = board.locator(".team-task", { hasText: "Tests [usage]" });
    await expect(tests.getByRole("button", { name: "Raise limit" })).toBeVisible({ timeout: 60_000 });
    await expect(tests).toContainText("$0.04 reported of $0.01");

    // A restart of the whole runtime, app and background server, keeps the board and starts nothing twice.
    const before = await teamWork(page);
    expect(before.jobs).toHaveLength(3);
    await closeApp(fixture);
    await stopDesktopDaemon(root);
    fixture = undefined;
    fixture = await launchDesktop(repo, root);
    page = fixture.page;
    await expect(page.locator(".project-label")).toContainText("repo");
    board = await openBoard(page);
    const testsAgain = board.locator(".team-task", { hasText: "Tests [usage]" });
    await expect(testsAgain.getByRole("button", { name: "Raise limit" })).toBeVisible({ timeout: 30_000 });
    expect(await teamWork(page)).toEqual(before);

    // Raising the limit lets the task go on. Every task is then done, and the branches are merged one at a
    // time. Frontend conflicts with Backend on shared.txt; the buddy fixing it ends without merging Frontend's
    // branch, so the team stops and asks instead of counting Frontend as merged.
    await testsAgain.getByLabel("New limit for Tests [usage]").fill("1");
    await testsAgain.getByRole("button", { name: "Raise limit" }).click();
    await expect(board).toContainText("ended without its work", { timeout: 120_000 });
    await expect(board.locator(".team-status")).toHaveText("Waiting for you");

    // Stopping the team asks once first.
    await board.getByRole("button", { name: "Stop team" }).click();
    const ask = board.getByRole("group", { name: "Stop team?" });
    await expect(ask).toBeVisible();
    await ask.getByRole("button", { name: "Stop team" }).click();
    await expect(board.locator(".team-status")).toHaveText("Stopped");
  } finally {
    if (fixture) await closeDesktop(fixture);
    else await rm(root, { recursive: true, force: true });
  }
});
