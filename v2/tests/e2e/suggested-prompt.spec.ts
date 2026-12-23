import { expect, test } from "@playwright/test";

import {
  closeDesktop,
  createGitFixture,
  type DesktopFixture,
  launchDesktop,
  openNewAgentOptions,
  sendChatMessage,
} from "./desktop-fixtures.js";

test("suggests the next message in the empty box, and stops when turned off in Settings", async () => {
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

    // The mock agent repeats the message, so its reply carries the same list of next steps.
    await sendChatMessage(page, "Build it\n\n## Next steps\n- Write tests for the login page\n- Update the docs");
    const composer = page.getByRole("textbox", { name: "Message Codex" });
    const hint = page.getByRole("button", { name: "Use suggested message: Write tests for the login page" });
    await expect(hint).toBeVisible({ timeout: 30_000 });
    await expect(composer).toHaveAttribute("placeholder", "Write tests for the login page");
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await page.screenshot({ path: test.info().outputPath(`suggestion-${colorScheme}.png`) });
    }

    await composer.press("Tab");
    await expect(composer).toHaveValue("Write tests for the login page");
    await expect(composer).toBeFocused();
    await expect(hint).toBeHidden();
    await expect(page.getByText("Mock response: Write tests")).toHaveCount(0);
    await composer.fill("");
    await expect(hint).toBeVisible();

    // The key sits right after the text, and a mouse click on it does the same as pressing it.
    const words = await page.locator(".composer-suggestion > span").boundingBox();
    const key = await hint.boundingBox();
    if (!words || !key) throw new Error("Expected the suggestion and its key on screen.");
    expect(key.x - (words.x + words.width)).toBeLessThan(16);
    expect(Math.abs(key.y + key.height / 2 - (words.y + words.height / 2))).toBeLessThan(4);
    await hint.click();
    await expect(composer).toHaveValue("Write tests for the login page");
    await expect(composer).toBeFocused();
    await expect(page.getByText("Mock response: Write tests")).toHaveCount(0);
    await composer.fill("");

    await expect(hint).toBeVisible();

    await page.keyboard.press("ControlOrMeta+,");
    const setting = page.getByRole("switch", { name: "Suggest your next message" });
    await expect(setting).toBeChecked({ timeout: 15_000 });
    await setting.scrollIntoViewIfNeeded();
    await page.screenshot({ path: test.info().outputPath("setting.png") });
    await setting.click();
    await expect(setting).not.toBeChecked();
    await page.keyboard.press("Escape");
    await expect(composer).toHaveAttribute("placeholder", /^Ask Codex/u);
    await expect(hint).toBeHidden();
  } finally {
    if (fixture) await closeDesktop(fixture);
  }
});
