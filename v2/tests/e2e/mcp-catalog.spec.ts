import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, test } from "@playwright/test";

import { closeDesktop, createGitFixture, type DesktopFixture, launchDesktop } from "./desktop-fixtures.js";

test("adds connectors from the gallery and MCP servers by remote URL", async () => {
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
    await expect(settings.getByRole("tab", { name: "Browse" })).toHaveAttribute("aria-selected", "true");
    await expect(settings.locator('[data-entry="claude-md-management"] .connector-logo svg')).toBeVisible();
    await settings.getByRole("button", { name: "Connectors", exact: true }).click();
    await expect(settings.locator('[data-entry="vercel"]')).toContainText("Vercel");
    await expect(settings.locator('[data-entry="vercel"] .connector-logo')).toBeVisible();

    const search = settings.getByRole("searchbox", { name: "Search integrations" });
    await search.fill("memory");
    await expect(settings.locator(".connector-card")).toHaveCount(1);
    await settings.getByRole("button", { name: "Add Memory" }).click();
    await expect(settings.locator('[data-entry="memory"]')).toHaveAttribute("data-state", "connected");

    await search.fill("github");
    const github = settings.locator('[data-entry="github"]');
    await github.getByRole("button", { name: "Use a token" }).click();
    const githubForm = github.getByRole("form", { name: "Connect GitHub" });
    await githubForm.getByLabel("Personal access token").fill("ghp_e2e_secret");
    await githubForm.getByRole("button", { name: "Connect" }).click();
    await expect(github).toHaveAttribute("data-state", "connected");
    await search.fill("");

    await settings.getByRole("tab", { name: "Custom" }).click();
    await settings.getByRole("button", { name: "Add server" }).click();
    const form = settings.getByRole("form", { name: "New MCP server" });
    await form.getByLabel("Name").fill("linear");
    // The list closes on scroll, and scrolling the trigger into view can land just after the click.
    const remoteOption = page.getByRole("option", { name: "Remote server", exact: true });
    await expect(async () => {
      if (!(await remoteOption.isVisible())) await form.getByRole("button", { name: /^Type: / }).click();
      await remoteOption.click({ timeout: 1_000 });
    }).toPass();
    await expect(form.getByRole("button", { name: "Type: Remote server" })).toBeVisible();
    await form.getByLabel("URL").fill("https://mcp.linear.app/mcp");
    await form.getByLabel("Sign in with browser (OAuth)").check();
    await form.getByRole("button", { name: "Add server" }).click();
    await expect(form).toHaveCount(0);
    await expect(settings.getByRole("status")).toContainText("Added linear. It is listed in Installed.");
    // A command server carrying a secret in its environment.
    await settings.getByRole("button", { name: "Add server" }).click();
    await form.getByLabel("Name").fill("repos");
    await form.getByLabel("Command").fill("npx");
    await form.getByLabel("Arguments").fill("-y\n@modelcontextprotocol/server-github");
    await form.getByLabel("Environment").fill("GITHUB_TOKEN=test-token");
    await form.getByRole("button", { name: "Add server" }).click();
    await expect(form).toHaveCount(0);

    await settings.getByRole("button", { name: "Installed", exact: true }).click();
    await expect(settings.getByRole("tab", { name: "Installed" })).toHaveAttribute("aria-selected", "true");
    await expect(settings).toContainText("ZLI gives these servers only to agents it starts.");

    const windows = process.platform === "win32";
    const rows = settings.locator(".mcp-row-command");
    await expect(rows).toHaveText([
      `${windows ? "cmd /c " : ""}npx -y @modelcontextprotocol/server-memory`,
      "https://api.githubcopilot.com/mcp/ · Authorization: ••••",
      "https://mcp.linear.app/mcp",
      "npx -y @modelcontextprotocol/server-github",
    ]);
    await expect(
      settings.locator(".mcp-row", { hasText: "mcp.linear.app" }).getByRole("button", { name: /Sign in/ }),
    ).toBeVisible();
    await expect(settings).not.toContainText("ghp_e2e_secret");
    await expect(settings).not.toContainText("Goose in a terminal cannot send headers");

    // With a system keychain the token is sealed on disk, never in the file as typed. A machine without one (some
    // Linux runners) saves it as typed, as Integrations then says.
    const safety = settings.locator(".mcp-safety > li").first();
    await expect(safety).toHaveClass(/is-(ok|warning)/u);
    const sealed = (await safety.getAttribute("class"))?.includes("is-ok") === true;
    if (process.platform === "win32") expect(sealed).toBe(true);
    const savedText = await readFile(join(root, "mcp-servers.json"), "utf8");
    if (sealed) expect(savedText).not.toContain("ghp_e2e_secret");
    if (sealed) expect(savedText).not.toContain("test-token");
    const saved = JSON.parse(savedText);
    expect(saved.servers).toEqual([
      {
        name: "memory",
        enabled: true,
        command: windows ? "cmd" : "npx",
        args: [...(windows ? ["/c", "npx"] : []), "-y", "@modelcontextprotocol/server-memory"],
        env: {},
      },
      {
        name: "github",
        enabled: true,
        transport: "http",
        url: "https://api.githubcopilot.com/mcp/",
        headers: { Authorization: sealed ? expect.stringMatching(/^sealed:v1:/u) : "Bearer ghp_e2e_secret" },
        oauth: false,
      },
      {
        name: "linear",
        enabled: true,
        transport: "http",
        url: "https://mcp.linear.app/mcp",
        headers: {},
        oauth: true,
      },
      {
        name: "repos",
        enabled: true,
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-github"],
        env: { GITHUB_TOKEN: sealed ? expect.stringMatching(/^sealed:v1:/u) : "test-token" },
      },
    ]);

    await settings.getByRole("button", { name: "Edit github" }).click();
    const edit = settings.getByRole("form", { name: "Edit MCP server" });
    await expect(edit.getByLabel("URL")).toHaveValue("https://api.githubcopilot.com/mcp/");
    await edit.getByRole("button", { name: "Cancel" }).click();

    await settings.getByRole("tab", { name: "Browse" }).click();
    await expect(settings.getByRole("searchbox", { name: "Search integrations" })).toBeVisible();
  } finally {
    if (fixture) await closeDesktop(fixture);
  }
});
