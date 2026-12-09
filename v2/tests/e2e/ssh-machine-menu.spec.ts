import { expect, test } from "@playwright/test";
import { closeDesktop, createGitFixture, launchDesktop } from "./desktop-fixtures.js";

test("adding an SSH alias never connects or switches without approval", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1");
  const { repo, root } = await createGitFixture();
  const app = await launchDesktop(repo, root);
  try {
    const page = app.page;
    const machine = page.getByRole("button", { name: "Machine: This computer" });
    await machine.click();
    await page.getByRole("menuitem", { name: /Add a remote machine/u }).click();
    const form = page.getByRole("dialog", { name: "Add a remote machine" });
    await form.getByRole("textbox").first().fill("zli-qa-never-connect");
    await form.getByRole("button", { name: "Add machine" }).click();
    await expect(form).toHaveCount(0);
    await machine.click();
    const remoteHost = page.getByRole("menuitemcheckbox", { name: "zli-qa-never-connect", exact: true });
    await expect(remoteHost).toBeDisabled();
    await app.app.evaluate(({ dialog }) => {
      dialog.showMessageBox = async (...args) => {
        const options = args.at(-1) as Electron.MessageBoxOptions;
        if (!options.detail?.includes("ssh zli-qa-never-connect zli-remote status")) {
          throw new Error("Missing SSH approval details");
        }
        return { response: options.cancelId ?? 0, checkboxChecked: false };
      };
    });
    await page.getByRole("menuitem", { name: /^Connect/u }).click();
    await machine.click();
    await expect(remoteHost).toBeDisabled();
    await page.getByRole("menuitem", { name: "Remove machine" }).click();
    await machine.click();
    await expect(page.getByRole("menuitem", { name: /Add a remote machine/u })).toBeVisible();
  } finally {
    await closeDesktop(app);
  }
});
