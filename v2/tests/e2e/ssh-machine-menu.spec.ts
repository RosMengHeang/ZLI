import { expect, test } from "@playwright/test";
import { closeDesktop, createGitFixture, launchDesktop } from "./desktop-fixtures.js";

test("adding an SSH host never connects or switches without approval", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1");
  const { repo, root } = await createGitFixture();
  const app = await launchDesktop(repo, root);
  try {
    const page = app.page;
    // Every approval is declined, and its text is kept so the test can check what ZLI would have run.
    await app.app.evaluate(({ dialog }) => {
      const asked: string[] = [];
      (globalThis as { zliAsked?: string[] }).zliAsked = asked;
      dialog.showMessageBox = async (...args) => {
        const options = args.at(-1) as Electron.MessageBoxOptions;
        asked.push(options.detail ?? "");
        return { response: options.cancelId ?? 1, checkboxChecked: false };
      };
    });
    const asked = () => app.app.evaluate(() => (globalThis as { zliAsked?: string[] }).zliAsked ?? []);

    await page.getByRole("button", { name: "Settings" }).click();
    const settings = page.getByRole("dialog", { name: "Settings" });
    await settings.getByRole("tab", { name: "Machines" }).click();
    await settings.getByRole("button", { name: /Add a remote machine/u }).click();
    const form = page.getByRole("dialog", { name: "Add a remote machine" });
    await form.getByRole("textbox").first().fill("zli-qa-never-connect");
    await form.getByRole("button", { name: "Add and connect" }).click();
    await expect(form).toHaveCount(0);

    await expect.poll(async () => (await asked()).length).toBe(1);
    const [detail] = await asked();
    expect(detail).toContain("ssh zli-qa-never-connect sh -s");
    expect(detail).toContain("ssh zli-qa-never-connect ~/.zli/bin/zli-remote status");

    const machines = settings.getByRole("list", { name: "Machines" });
    const row = machines.getByRole("listitem").filter({ hasText: "zli-qa-never-connect" });
    await expect(row).toBeVisible();
    await expect(row.getByRole("button", { name: "Show" })).toBeDisabled();
    await expect(row).not.toContainText("Connected");

    await row.getByRole("button", { name: "Actions for zli-qa-never-connect" }).click();
    await page.getByRole("menuitem", { name: "Remove machine" }).click();
    await expect(row).toHaveCount(0);
    await expect(settings.getByRole("button", { name: /Add a remote machine/u })).toBeVisible();
    expect(await asked()).toHaveLength(1);
  } finally {
    await closeDesktop(app);
  }
});
