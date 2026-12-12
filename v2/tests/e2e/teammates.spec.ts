import { expect, test } from "@playwright/test";

import {
  closeDesktop,
  createGitFixture,
  type DesktopFixture,
  launchDesktop,
  openNewAgentOptions,
  sendChatMessage,
} from "./desktop-fixtures.js";

test("assigns a job by @mention and keeps the next message in the original chat", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  const { root, repo } = await createGitFixture();
  let fixture: DesktopFixture | undefined;
  try {
    fixture = await launchDesktop(repo, root);
    const page = fixture.page;
    await expect(page.locator(".project-label")).toContainText("repo");

    await openNewAgentOptions(page);
    const newAgent = page.getByRole("dialog", { name: "New agent" });
    await newAgent.getByText("Codex", { exact: true }).click();
    await newAgent.getByText("Chat", { exact: true }).click();
    await newAgent.getByRole("button", { name: "Start agent" }).click();
    await sendChatMessage(page, "Add a login page");
    await expect(page.locator(".chat-message-assistant").first()).toBeVisible({ timeout: 30_000 });

    await page.getByRole("button", { name: "Add", exact: true }).last().click();
    await expect(page.getByRole("menuitem", { name: "Files", exact: true })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: /^Ask an agent/u })).toHaveCount(0);
    await page.keyboard.press("Escape");

    const composer = page.getByRole("textbox", { name: "Message Codex" });
    await composer.fill("@Build");
    const mentions = page.getByRole("listbox", { name: "Files, teammates, and buddies" });
    await mentions.getByRole("option", { name: /Builder/u }).click();
    await composer.pressSequentially("review the login page");
    await composer.press("Enter");
    await expect
      .poll(() =>
        page.evaluate(async () => {
          const state = await window.zli?.runtime.getProjection();
          const builder = state?.buddies?.find((buddy) => buddy.name === "Builder");
          return state?.tasks?.find((task) => task.buddyId === builder?.buddyId && task.origin.kind === "chat")?.goal;
        }),
      )
      .toBe("review the login page");

    await sendChatMessage(page, "Thanks, fix the login page");
    await expect(page.locator(".chat-message-user").last()).toContainText("Thanks, fix the login page");
    if (process.env.ZLI_E2E_SHOT) await page.screenshot({ path: process.env.ZLI_E2E_SHOT });
  } finally {
    await closeDesktop(fixture);
  }
});
