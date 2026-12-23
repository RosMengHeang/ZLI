import { expect, test } from "@playwright/test";
import {
  closeDesktop,
  createGitFixture,
  expandNewAgentOptions,
  launchDesktop,
  openNewAgentOptions,
} from "./desktop-fixtures.js";

test("cloud setup shows costs before connecting and keeps provider inputs separate", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1");
  const { repo, root } = await createGitFixture();
  const app = await launchDesktop(repo, root);
  try {
    const page = app.page;
    await page.getByRole("button", { name: "Settings" }).click();
    const settings = page.getByRole("dialog", { name: "Settings" });
    await settings.getByRole("tab", { name: "Machines" }).click();
    await settings.getByRole("button", { name: /Add a remote machine/u }).click();
    const form = page.getByRole("dialog", { name: "Add a remote machine" });
    await form.getByText("InstaBox cloud", { exact: true }).click();
    await expect(form).toContainText("100 GiB");
    await expect(form.getByRole("button", { name: "Connect InstaBox" })).toBeDisabled();
    await form.locator('input[type="password"]').fill("not-a-real-key");
    await form.getByText("Boat.dev", { exact: true }).first().click();
    await expect(form).toContainText("$20");
    await expect(form.locator('input[type="password"]')).toHaveValue("");
    await page.keyboard.press("Escape");
    await expect(form).toHaveCount(0);
    await expect(settings).toBeVisible();
    await page.keyboard.press("Escape");
    await openNewAgentOptions(page);
    await expandNewAgentOptions(page);
    await page.getByRole("button", { name: /Add machine/u }).click();
    await expect(form).toBeVisible();
  } finally {
    await closeDesktop(app);
  }
});
