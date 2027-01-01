import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, test } from "@playwright/test";

import { closeDesktop, createGitFixture, type DesktopFixture, launchDesktop } from "./desktop-fixtures.js";

test("keeps MCP servers added in Settings for every agent", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  const { root, repo } = await createGitFixture();
  let fixture: DesktopFixture | undefined;
  try {
    fixture = await launchDesktop(repo, root);
    const page = fixture.page;
    await expect(page.locator(".project-label")).toContainText("repo");

    await page.getByRole("button", { name: "Settings" }).click();
    const settings = page.getByRole("dialog", { name: "Settings" });
    await settings.getByRole("tab", { name: "Integrations" }).click();
    await settings.getByRole("tab", { name: "Installed" }).click();
    await expect(settings).toContainText("No servers yet.");
    await settings.getByRole("tab", { name: "Custom" }).click();
    await settings.getByRole("button", { name: "Add server" }).click();
    const form = settings.getByRole("form", { name: "New MCP server" });
    await form.getByLabel("Name").fill("github");
    await form.getByLabel("Command").fill("npx");
    await form.getByLabel("Arguments").fill("-y\n@modelcontextprotocol/server-github");
    await form.getByLabel("Environment").fill("GITHUB_TOKEN=test-token");
    await form.getByRole("button", { name: "Add server" }).click();
    await expect(form).toHaveCount(0);
    await settings.getByRole("tab", { name: "Installed" }).click();
    await expect(settings.locator(".mcp-row-command")).toHaveText("npx -y @modelcontextprotocol/server-github");
    await expect(settings).toContainText("ZLI gives these servers only to agents it starts.");

    // With a system keychain the token is sealed on disk, never saved as typed; without one it is kept as typed.
    const safety = settings.locator(".mcp-safety > li").first();
    await expect(safety).toHaveClass(/is-(ok|warning)/u);
    const sealed = (await safety.getAttribute("class"))?.includes("is-ok") === true;
    if (process.platform === "win32") expect(sealed).toBe(true);
    const savedText = await readFile(join(root, "mcp-servers.json"), "utf8");
    if (sealed) expect(savedText).not.toContain("test-token");
    const saved = JSON.parse(savedText);
    expect(saved.servers).toEqual([
      {
        name: "github",
        enabled: true,
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-github"],
        env: { GITHUB_TOKEN: sealed ? expect.stringMatching(/^sealed:v1:/u) : "test-token" },
      },
    ]);

    await settings.getByRole("switch", { name: "Give agents github" }).click();
    await expect(settings.getByRole("switch", { name: "Give agents github" })).not.toBeChecked();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Settings" }).click();
    await settings.getByRole("tab", { name: "Integrations" }).click();
    await settings.getByRole("tab", { name: "Installed" }).click();
    await expect(settings.getByRole("switch", { name: "Give agents github" })).not.toBeChecked();

    await settings.getByRole("button", { name: "Remove github" }).click();
    await settings.getByRole("button", { name: "Remove", exact: true }).click();
    await expect(settings).toContainText("No servers yet.");
  } finally {
    if (fixture) await closeDesktop(fixture);
  }
});
