import { execFileSync } from "node:child_process";
import { rename } from "node:fs/promises";
import { join } from "node:path";

import { expect, type Page, test } from "@playwright/test";

import { closeDesktop, createGitFixture, launchDesktop } from "./desktop-fixtures.js";

const WIDTHS = [840, 700, 640, 600, 562, 558, 522, 518, 482, 478, 442, 438, 400, 360, 322, 318, 300, 280];

/** The parts of the bar under the message box that touch, or whose icons and words leave their own box. */
async function collisions(page: Page, width: number): Promise<string[]> {
  return page.evaluate(async (columnWidth) => {
    const column = document.querySelector<HTMLElement>(".chat-dock .chat-column");
    const bar = document.querySelector<HTMLElement>(".composer-below");
    if (!column || !bar) return ["the bar is missing"];
    column.style.width = `${columnWidth}px`;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const shown = (element: Element) => element.getBoundingClientRect().width > 0;
    const parts = [
      ...bar.querySelectorAll<HTMLElement>(".composer-workspace-item, .composer-isolate, .composer-permission"),
    ].filter(shown);
    const edge = bar.getBoundingClientRect().right;
    const problems: string[] = [];
    parts.forEach((part, index) => {
      const box = part.getBoundingClientRect();
      const name = `${columnWidth}px: "${part.textContent}"`;
      const next = parts[index + 1]?.getBoundingClientRect();
      if (next && box.right > next.left + 0.5) problems.push(`${name} runs into the next part`);
      if (box.right > edge + 0.5) problems.push(`${name} leaves the bar`);
      for (const child of [...part.children].filter((entry) => entry.tagName !== "INPUT" && shown(entry))) {
        if (child.getBoundingClientRect().right > box.right + 0.5) problems.push(`${name} is cut off`);
      }
    });
    return problems;
  }, width);
}

test("the bar under the message box never overlaps, whatever the names and width", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  const { repo, root } = await createGitFixture();
  const named = join(root, "a-project-folder-with-a-really-long-name");
  await rename(repo, named);
  execFileSync("git", ["-C", named, "checkout", "-q", "-b", "feat/a-branch-with-a-really-long-name-for-one-bar"]);
  const app = await launchDesktop(named, root);
  try {
    const page = app.page;
    const check = async () => {
      const found: string[] = [];
      for (const width of WIDTHS) found.push(...(await collisions(page, width)));
      expect(found).toEqual([]);
    };
    await page.locator(".sidebar-new-agent").click();
    await expect(page.locator(".composer-below .is-branch")).toBeVisible({ timeout: 30_000 });
    const place = page.locator(".composer-below .is-machine");
    await expect(place).toContainText("Local");
    // The longest permission name leaves the least room.
    await page.locator(".composer-permission").click();
    await page
      .getByRole("option", { name: /Bypass|Full access/u })
      .first()
      .click();
    await check();

    // The longest name of a place. Closing the settings keeps the choice.
    await place.click();
    await page.getByRole("option", { name: /^New sandbox/u }).click();
    const setup = page.getByRole("dialog", { name: "New sandbox settings" });
    await setup.getByRole("button", { name: "Cancel" }).click();
    await expect(place).toContainText("New sandbox");
    await check();

    // An added machine keeps the bar as it is. The connection is declined, so nothing is reached.
    await app.app.evaluate(({ dialog }) => {
      dialog.showMessageBox = async (...args) => {
        const options = args.at(-1) as Electron.MessageBoxOptions;
        return { response: options.cancelId ?? 1, checkboxChecked: false };
      };
    });
    await page.getByRole("button", { name: "Settings" }).click();
    const settings = page.getByRole("dialog", { name: "Settings" });
    await settings.getByRole("tab", { name: "Machines" }).click();
    await settings.getByRole("button", { name: /Add a remote machine/u }).click();
    const form = page.getByRole("dialog", { name: "Add a remote machine" });
    await form.getByRole("textbox").first().fill("zli-qa-never-connect");
    await form.getByRole("button", { name: "Add and connect" }).click();
    await expect(form).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(place).toBeVisible();
    await check();
    if (process.env.ZLI_E2E_SHOT) {
      await collisions(page, 680);
      await page.screenshot({ path: process.env.ZLI_E2E_SHOT });
    }
  } finally {
    await closeDesktop(app);
  }
});
