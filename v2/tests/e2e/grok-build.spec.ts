import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  closeDesktop,
  expandNewAgentOptions,
  fillNewAgent,
  launchDesktop,
  openNewAgentOptions,
} from "./desktop-fixtures.js";

test("Grok Build switches from SDK sign-in to an authenticated unified CLI on refresh", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1" || process.platform !== "win32", "Windows desktop integration");
  const root = await mkdtemp(join(tmpdir(), "zli-grok-ui-"));
  const repo = join(root, "repo");
  await mkdir(repo);
  await mkdir(join(root, "AppData", "Roaming"), { recursive: true });
  await mkdir(join(root, "AppData", "Local"), { recursive: true });
  const fixture = await launchDesktop(repo, root, {
    env: {
      ZLI_TEST_PROVIDER: "",
      HOME: root,
      USERPROFILE: root,
      APPDATA: root,
      LOCALAPPDATA: root,
      GROK_HOME: join(root, ".grok"),
      XAI_API_KEY: "",
      CURSOR_API_KEY: "",
      CURSOR_AUTH_TOKEN: "",
      ZLI_LEGACY_GROK_CLI: "",
      PATH: [root, join(process.env.SystemRoot ?? "C:\\Windows", "System32")].join(delimiter),
    },
  });
  try {
    const page = fixture.page;
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "Settings" });
    await settings.getByRole("tab", { name: "Providers" }).click();
    const agents = settings.getByRole("tablist", { name: "Agents" });
    const grok = agents.getByRole("tab", { name: /^(Grok|Cursor)/ });
    await expect(grok).toHaveCount(1);
    await expect(grok).toContainText("Grok Build");
    await expect(grok).toContainText("Not signed in");
    await grok.click();
    await expect(settings.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
    await settings.getByRole("button", { name: "Add Grok Build account" }).click();
    await expect(settings.getByRole("form", { name: "New Grok Build account" })).toBeVisible();
    await settings.getByRole("button", { name: "Cancel", exact: true }).click();
    const install = (output: string) =>
      writeFile(
        join(root, "grok.cmd"),
        [
          "@echo off",
          'if "%~1"=="--version" echo grok 2.0.21 [unified]',
          `if "%~1"=="models" echo ${output}`,
          'if "%~1"=="models" echo Available models:',
          'if "%~1"=="models" echo * grok-4.7 (default)',
          'if "%~1"=="models" echo - composer-2.5',
        ].join("\r\n"),
      );
    await install("You are logged in with cursor.com.");
    await settings.getByRole("button", { name: "Re-check" }).click();
    await expect(grok).toContainText("Signed in");
    await expect(settings.getByText("Grok CLI", { exact: true })).toBeVisible();
    await expect(settings.getByRole("button", { name: "Sign out", exact: true })).toHaveCount(0);
    await install("You are not authenticated.");
    await settings.getByRole("button", { name: "Check again", exact: true }).click();
    await expect(grok).toContainText("Not signed in");
    await install("You are logged in with cursor.com.");
    await settings.getByRole("button", { name: "Re-check" }).click();
    await expect(grok).toContainText("Signed in");
    await page.keyboard.press("Escape");
    await openNewAgentOptions(page);
    const dialog = page.getByRole("dialog", { name: "New agent" });
    await fillNewAgent(page, { agent: "Grok Build" });
    await expandNewAgentOptions(page);
    await expect(dialog.getByRole("textbox", { name: "Name", exact: true })).toBeVisible();
    await expect(dialog.getByText("Terminal", { exact: true })).toHaveCount(0);
    // In a short window the click scrolls the dialog to the picker, and a scroll closes an open picker: retry the open.
    await expect(async () => {
      const model = dialog.getByRole("button", { name: "Model: grok-4.7" });
      if ((await model.getAttribute("aria-expanded")) !== "true") await model.click();
      await expect(page.getByRole("option", { name: "composer-2.5" })).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: 15_000 });
  } finally {
    await closeDesktop(fixture);
  }
});
