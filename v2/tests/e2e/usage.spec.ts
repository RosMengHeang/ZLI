import { expect, test } from "@playwright/test";

import {
  closeDesktop,
  createGitFixture,
  type DesktopFixture,
  launchDesktop,
  openNewAgentOptions,
  sendChatMessage,
} from "./desktop-fixtures.js";

test("shows a chat's context use, plan limits in the sidebar, and the Usage page", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  const { root, repo } = await createGitFixture();
  let fixture: DesktopFixture | undefined;
  try {
    fixture = await launchDesktop(repo, root);
    const page = fixture.page;
    await expect(page.locator(".project-label")).toContainText("repo");

    await openNewAgentOptions(page);
    const newAgent = page.getByRole("dialog", { name: "New agent" });
    await newAgent.getByText("Codex", { exact: true }).click();
    await newAgent.getByText("Chat", { exact: true }).click();
    await newAgent.getByRole("button", { name: "Start agent" }).click();
    await sendChatMessage(page, "[usage] summarize the repo");
    await expect(page.locator(".chat-log").getByText("Mock response: [usage] summarize the repo")).toBeVisible({
      timeout: 30_000,
    });
    // The chat's context use is the composer's ring; clicking it pins its popup with the share in big type.
    const contextRing = page.getByRole("button", { name: "Context: 7% used", exact: true }).first();
    await contextRing.click();
    await expect(page.locator(".context-popup-percent")).toHaveText(/^7% used/u);
    await page.keyboard.press("Escape");
    await expect(page.locator(".context-popup")).toHaveCount(0);

    // Plan limits show from the start as a ring per agent in the footer, the selected Codex chat's agent first,
    // with Settings as an icon beside them.
    const limits = page.locator(".sidebar-footer").getByRole("group", { name: "Plan limits", exact: true });
    const firstRing = limits.locator(".usage-ring").first();
    await expect(firstRing.locator(".provider-mark-codex")).toBeVisible();
    const codex = limits.getByRole("button", { name: "Codex plan limits", exact: true });
    await expect(codex).toHaveAttribute("aria-expanded", "false");
    await expect(codex).toHaveAttribute("data-tooltip", /^Codex: 5-hour limit 34% used/u);
    await expect(page.locator(".sidebar-footer").getByRole("button", { name: "Settings", exact: true })).toHaveText("");
    const card = page.locator(".usage-card");
    await expect(card).toHaveCount(0);
    // A ring opens that agent's card: each limit with its share and when it resets.
    await limits.getByRole("button", { name: "Claude Code plan limits", exact: true }).click();
    await expect(card).toHaveAttribute("aria-label", "Claude Code usage");
    await expect(card.locator(".usage-strip-name").first()).toContainText("Claude Code");
    await expect(card.locator(".usage-strip-window-label").first()).toHaveText("5h");
    await expect(card.locator(".usage-strip-window-percent").first()).toHaveText("86%");
    // Every circle says when it resets, the same way; a narrow card keeps just the countdown.
    await expect(card.locator(".usage-strip-window-reset").first()).toHaveText(/^Resets in \d+m/u);
    // Choose agents opens Settings on Providers, where the sidebar's usage is set up.
    await card.getByRole("button", { name: "Choose agents" }).click();
    await expect(card).toHaveCount(0);
    const settings = page.getByRole("dialog", { name: "Settings" });
    await expect(settings.getByRole("tab", { name: "Providers" })).toHaveAttribute("aria-selected", "true");
    // Pinned there, that agent's ring leads instead of the selected chat's.
    // Settings scrolls to the section as it opens, and a scroll closes an open picker, so open it once it holds.
    const footerAgent = settings.getByRole("button", { name: /^Agent in the footer/u });
    await expect(async () => {
      if ((await footerAgent.getAttribute("aria-expanded")) !== "true") await footerAgent.click();
      await page.getByRole("option", { name: /^Grok Build/u }).click({ timeout: 1_000 });
    }).toPass({ timeout: 15_000 });
    await page.keyboard.press("Escape");
    await expect(settings).toHaveCount(0);
    await expect(firstRing.locator(".provider-mark-cursor-agent")).toBeVisible();

    // Token use and cost have their own page in Settings.
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await settings.getByRole("tab", { name: "Usage", exact: true }).click();
    await expect(settings.getByRole("tab", { name: "Usage", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(settings.locator(".settings-page-title")).toHaveText("Usage");
    await page.keyboard.press("Escape");
    await expect(settings).toHaveCount(0);
  } finally {
    if (fixture) await closeDesktop(fixture);
  }
});
