import { expect, test } from "@playwright/test";
import { closeDesktop, createGitFixture, launchDesktop, openNewAgentOptions } from "./desktop-fixtures.js";

test("cloud setup lists every service and keeps their inputs separate", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1");
  const { repo, root } = await createGitFixture();
  const app = await launchDesktop(repo, root);
  try {
    const page = app.page;
    await page.getByRole("button", { name: "Settings" }).click();
    const settings = page.getByRole("dialog", { name: "Settings" });
    await settings.getByRole("tab", { name: "Machines" }).click();
    await settings.getByRole("button", { name: /Sandboxes and servers/u }).click();
    const sandboxes = page.getByRole("dialog", { name: "Sandboxes and servers" });
    await expect(sandboxes.getByRole("list", { name: "Sandboxes" }).getByRole("listitem")).toHaveCount(13);
    await expect(sandboxes.getByRole("list", { name: "Cloud servers" }).getByRole("listitem")).toHaveCount(4);
    await sandboxes.getByRole("button", { name: "Connect InstaBox" }).click();
    await expect(sandboxes).toContainText("8 GiB RAM");
    await expect(sandboxes.getByRole("button", { name: "Connect InstaBox" })).toBeDisabled();
    await sandboxes.locator('input[type="password"]').fill("not-a-real-key");
    await sandboxes.getByRole("button", { name: "Back" }).click();
    await sandboxes.getByRole("button", { name: "Connect Boat.dev" }).click();
    await expect(sandboxes).toContainText("Ubuntu VM with Docker");
    await expect(sandboxes.locator('input[type="password"]')).toHaveValue("");
    await page.keyboard.press("Escape");
    await expect(sandboxes).toHaveCount(0);
    await expect(settings).toBeVisible();
    await page.keyboard.press("Escape");
    await openNewAgentOptions(page);
    await page.getByRole("button", { name: /Add machine/u }).click();
    await expect(page.getByRole("dialog", { name: "Add a remote machine" })).toBeVisible();
  } finally {
    await closeDesktop(app);
  }
});
