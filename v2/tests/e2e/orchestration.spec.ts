import { expect, test } from "@playwright/test";
import {
  closeDesktop,
  createGitFixture,
  launchDesktop,
  openNewAgentOptions,
  sendChatMessage,
} from "./desktop-fixtures.js";

test("starts a team from a chat, edits dependencies, and reopens its board", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  const { root, repo } = await createGitFixture();
  const fixture = await launchDesktop(repo, root);
  const { page } = fixture;
  try {
    await expect(page.locator(".project-label")).toContainText("repo");
    await page.getByRole("button", { name: "Settings" }).click();
    const settings = page.getByRole("dialog", { name: "Settings" });
    await settings.getByRole("tab", { name: "Agents", exact: true }).click();
    const modes = settings.getByRole("group", { name: "Delegation", exact: true });
    await expect(modes.getByRole("button", { name: "Auto" })).toHaveAttribute("aria-pressed", "true");
    for (const name of ["Solo", "Team"]) {
      const choice = modes.getByRole("button", { name });
      await choice.click();
      await expect(choice).toHaveAttribute("aria-pressed", "true");
    }
    await page.keyboard.press("Escape");
    await openNewAgentOptions(page);
    const dialog = page.getByRole("dialog", { name: "New agent" });
    await dialog.getByText("Codex", { exact: true }).click();
    await dialog.getByText("Chat", { exact: true }).click();
    await dialog.getByRole("button", { name: "Start agent" }).click();
    const plan = async () => {
      await page.getByRole("button", { name: "Add", exact: true }).last().click();
      await page.getByRole("menuitem", { name: /Plan with a team/u }).click();
    };
    await page.getByRole("button", { name: "Use chat instead" }).click();
    await plan();
    await sendChatMessage(page, "Build and test a settings page");
    const board = page.getByRole("dialog", { name: "Team progress" });
    await expect(board).toContainText("Build and test a settings page");
    const receipt = await page.evaluate(async () => {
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
            { planTaskId: crypto.randomUUID(), title: "Build settings" },
            { planTaskId: crypto.randomUUID(), title: "Test settings" },
          ],
        },
      });
    });
    expect(receipt?.accepted).toBe(true);
    await board.getByRole("checkbox", { name: "Build settings" }).check();
    await board.getByRole("button", { name: "Go", exact: true }).click();
    await expect(board).toContainText("Waiting for Build settings");
    await page.keyboard.press("Escape");
    await expect(board).toHaveCount(0);
    await page.getByRole("button", { name: /Team · .*Build and test/u }).click();
    await expect(board).toContainText("Waiting for Build settings");
    await board.getByRole("button", { name: "Stop team" }).click();
    await board.getByRole("group", { name: "Stop team?" }).getByRole("button", { name: "Stop team" }).click();
    await expect(board).toContainText("Stopped");
  } finally {
    await closeDesktop(fixture);
  }
});
