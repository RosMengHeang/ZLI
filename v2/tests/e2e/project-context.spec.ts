import { expect, test } from "@playwright/test";
import {
  closeDesktop,
  createGitFixture,
  launchDesktop,
  openNewAgentOptions,
  sendChatMessage,
} from "./desktop-fixtures.js";

test("updates project notes without replacing local edits and warns before compaction", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  const { repo, root } = await createGitFixture();
  const fixture = await launchDesktop(repo, root);
  try {
    const { page } = fixture;
    await expect(page.locator(".project-label")).toContainText("repo");
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "Settings" });
    await settings.getByRole("tab", { name: "Projects" }).click();
    await settings.locator(".project-open").first().click();
    const field = settings.locator(".project-notes textarea").first();
    const save = settings.getByRole("button", { name: "Save notes" });
    const update = (architecture: string) =>
      page.evaluate(async (value) => {
        const runtime = window.zli?.runtime;
        const projectId = (await runtime?.getProjection())?.projects[0]?.projectId;
        if (!runtime || !projectId) throw new Error("Project not loaded");
        const reply = await runtime.dispatch({
          protocolVersion: 1,
          commandId: crypto.randomUUID(),
          command: { type: "project.notes.set", projectId, notes: { architecture: value } },
        });
        if (!reply?.accepted) throw new Error("Notes update refused");
      }, architecture);
    await update("Shared library");
    await expect(field).toHaveValue("Shared library");
    await field.fill("Local edit");
    await update("Revised library");
    await expect(field).toHaveValue("Local edit");
    await settings.getByRole("button", { name: "Discard", exact: true }).click();
    await expect(field).toHaveValue("Revised library");
    await field.fill("Use the shared library");
    await save.click();
    await expect(save).toBeDisabled();
    await page.keyboard.press("Escape");
    await openNewAgentOptions(page);
    const dialog = page.getByRole("dialog", { name: "New agent" });
    await dialog.getByText("Codex", { exact: true }).click();
    await dialog.getByText("Chat", { exact: true }).click();
    await dialog.getByRole("button", { name: "Start agent" }).click();
    await sendChatMessage(page, "[usage] [near-limit] explain this project");
    await expect(page.locator(".chat-log")).toContainText("Use the shared library");
    await expect(page.getByText(/Context is 82% full/u)).toBeVisible();
    await expect(page.getByRole("button", { name: "Compact now", exact: true })).toBeEnabled();
  } finally {
    await closeDesktop(fixture);
  }
});
