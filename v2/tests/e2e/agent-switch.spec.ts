import { join } from "node:path";

import { expect, test } from "@playwright/test";

import {
  closeDesktop,
  createGitFixture,
  type DesktopFixture,
  launchDesktop,
  openNewAgentOptions,
  sendChatMessage,
} from "./desktop-fixtures.js";

test("a started chat switches to another account from the model picker without asking first", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  const { root, repo } = await createGitFixture();
  const shots = process.env.ZLI_E2E_SHOTS;
  let fixture: DesktopFixture | undefined;
  try {
    fixture = await launchDesktop(repo, root);
    const page = fixture.page;
    await expect(page.locator(".project-label")).toContainText("repo");

    // A second Codex login gives the picker another agent row to switch to. Adding one through Settings is
    // covered by accounts.spec.ts, so this saves it directly and reloads the window to read it.
    const saved = await page.evaluate(() =>
      window.zli?.runtime.dispatch({
        protocolVersion: 1,
        commandId: crypto.randomUUID(),
        command: {
          type: "accounts.save",
          account: { provider: "codex", label: "Work key", kind: "api-key", apiKey: "sk-e2e-switch-key-1234" },
        },
      }),
    );
    expect(saved?.accepted).toBe(true);
    await page.reload();
    await expect(page.locator(".project-label")).toContainText("repo");

    await openNewAgentOptions(page);
    const newAgent = page.getByRole("dialog", { name: "New agent" });
    await newAgent.getByText("Codex", { exact: true }).click();
    await newAgent.getByText("Chat", { exact: true }).click();
    await newAgent.getByRole("button", { name: "Start agent" }).click();
    await sendChatMessage(page, "Check the cache");
    await expect(page.locator(".chat-log").getByText(/Mock response: Check the cache/u)).toBeVisible({
      timeout: 30_000,
    });

    await page.locator(".composer-model").click();
    const workKey = page.locator('[aria-label="Agent"] [role="option"][data-label="Codex Work key"]');
    await workKey.hover();
    const models = page.getByRole("listbox", { name: "Codex, Work key models" });
    await expect(models).toBeVisible();
    if (shots) await page.screenshot({ path: join(shots, "1-picker-open.png") });
    await models.getByRole("option").first().click();

    await expect(page.getByRole("dialog", { name: "Switch agent" })).toHaveCount(0);
    await expect(page.locator(".agent-tile .tile-title")).toHaveAttribute("title", /Account: Work key/u, {
      timeout: 30_000,
    });
    await expect(page.getByRole("dialog", { name: "Switch agent" })).toHaveCount(0);
    // The rule where the chat moved shows both ends as the agent's mark with its model, naming the login that changed.
    const ends = page.locator(".chat-switch-end");
    await expect(ends).toHaveCount(2);
    await expect(ends.nth(0)).toContainText("Usual login");
    await expect(ends.nth(1)).toContainText("Work key");
    await expect(ends.nth(0).locator(".provider-mark-codex")).toHaveCount(1);
    await expect(ends.nth(1).locator(".provider-mark-codex")).toHaveCount(1);
    if (shots) {
      await page.screenshot({ path: join(shots, "2-after-switch.png") });
      await page.locator(".chat-switch").screenshot({ path: join(shots, "3-switch-divider.png") });
    }
  } finally {
    if (fixture) await closeDesktop(fixture);
  }
});
