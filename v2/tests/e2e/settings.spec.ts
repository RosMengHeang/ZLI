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
} from "./desktop-fixtures.js";

test("changes New agent defaults, branch names, and shortcuts from Settings", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  const { root, repo } = await createGitFixture();
  let fixture: DesktopFixture | undefined;
  // Window storage outlives the test profile, so the person's own settings are put back afterwards.
  let saved: string | null = null;
  try {
    fixture = await launchDesktop(repo, root);
    const page = fixture.page;
    saved = await page.evaluate(() => window.localStorage.getItem("zli.settings.v1"));
    await expect(page.locator(".project-label")).toContainText("repo");

    await page.getByRole("button", { name: "Settings" }).click();
    const settings = page.getByRole("dialog", { name: "Settings" });
    await settings.getByRole("button", { name: /^Agent: /u }).click();
    await page.getByRole("option", { name: "Codex", exact: true }).click();
    await settings.getByRole("button", { name: /^View: /u }).click();
    await page.getByRole("option", { name: "Chat", exact: true }).click();
    await expect(settings.getByRole("button", { name: "View: Chat" })).toBeVisible();

    await settings.getByRole("tab", { name: "Worktrees" }).click();
    await settings.getByLabel("Branch name template").fill("task/{agent}-{random}");
    await expect(settings).toContainText("task/codex-k3f9");

    await settings.getByRole("tab", { name: "Shortcuts" }).click();
    await settings.getByRole("button", { name: /^New agent, .+\. Change shortcut$/u }).click();
    await page.keyboard.press("Control+Shift+Y");
    await expect(settings.getByRole("button", { name: /^New agent, .+Y\. Change shortcut$/u })).toBeVisible();

    await settings.getByRole("tab", { name: "General" }).click();
    const notify = settings.getByRole("switch", { name: /^Desktop notifications/u });
    await expect(notify).toBeChecked();
    await notify.click();
    await expect(notify).not.toBeChecked();
    await expect(settings.getByRole("switch", { name: /^Sound/u })).toBeDisabled();
    await notify.click();

    await page.keyboard.press("Escape");
    await expect(settings).toHaveCount(0);
    // Chat only keeps the terminal out of sight; the panels open from the right-panel switch.
    await expect(page.locator(".topbar-tools").getByRole("button", { name: "Terminal", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Right panel", exact: true })).toBeVisible();

    // In Chat the new-agent shortcut opens a chat at once; the dialog with every option is in the palette.
    await page.keyboard.press("Control+Shift+Y");
    await expect(page.getByRole("dialog", { name: "New agent" })).toHaveCount(0);
    await expect(page.getByRole("textbox", { name: /^Message / }).first()).toBeVisible();
    await page.keyboard.press("Control+K");
    await page.getByRole("textbox", { name: "Search commands" }).fill("New agent with options");
    await page.keyboard.press("Enter");
    const newAgent = page.getByRole("dialog", { name: "New agent" });
    await expect(newAgent).toBeVisible();
    await expect(newAgent.getByRole("button", { name: "Agent: Codex", exact: true })).toBeVisible();
    await fillNewAgent(page, { workspace: "New worktree" });
    await expandNewAgentOptions(page);
    await expect(newAgent.getByLabel("Branch name")).toHaveValue(/^task\/codex-[a-z0-9]{4}$/u);
    // Chat only: the dialog starts a chat and does not offer the terminal.
    await expect(newAgent.getByRole("radio", { name: /Terminal/u })).toHaveCount(0);
  } finally {
    if (fixture) {
      await fixture.page
        .evaluate((value) => {
          if (value === null) window.localStorage.removeItem("zli.settings.v1");
          else window.localStorage.setItem("zli.settings.v1", value);
        }, saved)
        .catch(() => undefined);
      await closeDesktop(fixture);
    }
  }
});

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

test("removes a project from Settings after asking, and leaves its folder on disk", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  const { root, repo } = await createGitFixture();
  let fixture: DesktopFixture | undefined;
  try {
    fixture = await launchDesktop(repo, root);
    const page = fixture.page;
    await expect(page.locator(".project-label")).toContainText("repo");

    await page.getByRole("button", { name: "Settings" }).click();
    const settings = page.getByRole("dialog", { name: "Settings" });
    await settings.getByRole("tab", { name: "Projects" }).click();
    const projects = settings.getByRole("list", { name: "Projects" });
    await expect(projects.getByRole("listitem")).toHaveCount(1);
    await expect(projects).toContainText(repo);
    // A project opens on its own page; Remove there asks first, with Keep in focus.
    await settings.locator(".project-open").first().click();
    await settings.getByRole("button", { name: "Remove", exact: true }).click();
    await expect(settings).toContainText("Remove repo from ZLI?");
    await expect(settings.getByRole("button", { name: "Keep" })).toBeFocused();
    await settings.getByRole("button", { name: "Keep" }).click();
    await expect(settings).not.toContainText("Remove repo from ZLI?");
    await expect(page.locator(".project-label")).toContainText("repo");

    await settings.getByRole("button", { name: "Remove", exact: true }).click();
    await settings.locator(".project-remove-actions").getByRole("button", { name: "Remove", exact: true }).click();
    await expect(settings).toContainText("Removed repo from ZLI. Its folder is still on disk.");
    await expect(settings.getByRole("button", { name: "Add project" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".project-label")).toHaveCount(0);
    expect((await stat(join(repo, ".git"))).isDirectory()).toBe(true);

    // With no project left, New chat still opens a chat; its folder tab adds the next project.
    await page.locator(".sidebar-new-agent").click();
    await expect(page.getByRole("textbox", { name: "Message the agent" })).toBeFocused();
    // Sending before a folder is picked opens the folder menu instead of losing the message.
    await page.getByRole("textbox", { name: "Message the agent" }).fill("Add a dark mode");
    await page.keyboard.press("Enter");
    const folders = page.getByRole("listbox", { name: "Choose a project" });
    await expect(folders.getByRole("option", { name: /Open a folder/u })).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Message the agent" })).toHaveValue("Add a dark mode");
    if (process.env.ZLI_E2E_SHOT) await page.screenshot({ path: process.env.ZLI_E2E_SHOT });
  } finally {
    if (fixture) await closeDesktop(fixture);
  }
});
