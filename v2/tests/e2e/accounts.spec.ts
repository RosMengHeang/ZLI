import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";

import { expect, test } from "@playwright/test";

import {
  closeDesktop,
  createGitFixture,
  type DesktopFixture,
  expandNewAgentOptions,
  fillNewAgent,
  launchDesktop,
  openNewAgentOptions,
  pickInNewAgent,
  sendChatMessage,
  submitNewAgent,
} from "./desktop-fixtures.js";

const API_KEY = "sk-e2e-account-key-9876";

test("runs a chat under an API key account picked in the New agent dialog", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  const { root, repo } = await createGitFixture();
  let fixture: DesktopFixture | undefined;
  try {
    fixture = await launchDesktop(repo, root);
    const page = fixture.page;
    await expect(page.locator(".project-label")).toContainText("repo");

    await page.getByRole("button", { name: "Settings" }).click();
    const settings = page.getByRole("dialog", { name: "Settings" });
    await settings.getByRole("tab", { name: "Providers" }).click();
    // Providers lists the agents on the left and shows one agent's accounts at a time.
    const codexTab = settings.getByRole("tablist", { name: "Agents" }).getByRole("tab", { name: /^Codex/u });
    await codexTab.click();
    await expect(codexTab).toHaveAttribute("aria-selected", "true");
    const codex = settings.getByRole("region", { name: "Codex accounts" });
    await codex.getByRole("button", { name: "Add Codex account" }).click();
    const form = settings.getByRole("form", { name: "New Codex account" });
    await form.getByLabel("Name").fill("Work key");
    // Settings scrolls the form into view as it opens, and a scroll closes an open picker: open and pick in one retry.
    await expect(async () => {
      const kind = form.getByRole("button", { name: /^Kind:/u });
      if ((await kind.getAttribute("aria-expanded")) !== "true") await kind.click();
      await page.getByRole("option", { name: "API key", exact: true }).click({ timeout: 1_000 });
    }).toPass({ timeout: 15_000 });
    await form.getByRole("textbox", { name: "API key" }).fill(API_KEY);
    await form.getByRole("button", { name: "Add account" }).click();
    await expect(form).toHaveCount(0);
    await expect(codex).toContainText("Work key");
    // The key shows only by its last four, on the line under the account's name.
    await expect(codex).toContainText("•••• 9876");
    await expect(settings).not.toContainText(API_KEY);

    const file = join(root, "accounts.json");
    expect(await readFile(file, "utf8")).toContain(API_KEY);
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
    await page.keyboard.press("Escape");
    await expect(settings).toHaveCount(0);

    await openNewAgentOptions(page);
    const newAgent = page.getByRole("dialog", { name: "New agent" });
    await fillNewAgent(page);
    await expandNewAgentOptions(page);
    await expect(newAgent.getByRole("button", { name: "Account: Usual login" })).toBeVisible();
    await pickInNewAgent(page, "Account", "Work key");
    await submitNewAgent(page);

    // The tile names the account in its title's hover text rather than in the header.
    await expect(page.locator(".agent-tile .tile-title")).toHaveAttribute("title", /Account: Work key/u);
    await sendChatMessage(page, "[account] which login");
    await expect(page.getByText("Account environment: CODEX_HOME")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole("button", { name: /, Codex \(Work key\),/u })).toBeVisible();
  } finally {
    if (fixture) await closeDesktop(fixture);
  }
});
