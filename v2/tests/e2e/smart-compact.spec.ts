import { expect, test } from "@playwright/test";
import {
  closeApp,
  closeDesktop,
  createGitFixture,
  launchDesktop,
  openNewAgentOptions,
  sendChatMessage,
  stopDesktopDaemon,
} from "./desktop-fixtures.js";

test("compacts a long chat before the next message once its cache expired, and keeps its meter after a restart", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  const { repo, root } = await createGitFixture();
  const env = { ZLI_MOCK_COMPACTION: "native" };
  let fixture = await launchDesktop(repo, root, { env });
  try {
    let { page } = fixture;
    await openNewAgentOptions(page);
    const dialog = page.getByRole("dialog", { name: "New agent" });
    await dialog.getByText("Codex", { exact: true }).click();
    await dialog.getByText("Chat", { exact: true }).click();
    await dialog.getByRole("button", { name: "Start agent" }).click();
    await sendChatMessage(page, "[long-idle] explain this project");
    await expect(chipOn(page)).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByRole("button", { name: "Context: 24% used" })).toBeVisible();

    await closeApp(fixture);
    await stopDesktopDaemon(root);
    fixture = await launchDesktop(repo, root, { env });
    page = fixture.page;
    await expect(page.getByRole("button", { name: "Context: 24% used" })).toBeVisible();
    await expect(chipOn(page)).toBeVisible();
    if (process.env.ZLI_E2E_SHOTS) await page.screenshot({ path: `${process.env.ZLI_E2E_SHOTS}/before.png` });

    await sendChatMessage(page, "now add the tests");
    await expect(page.getByText("Compacted 240k → 18k tokens")).toBeVisible();
    await expect(page.locator(".chat-message-user").last()).toContainText("now add the tests");
    // The reply is in, so the reading below is the one that stays.
    await expect(page.locator(".chat-log")).toContainText("</kept-by-zli>");
    await expect(page.getByRole("button", { name: "Send", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Context: 2% used" })).toBeVisible();
    await expect(chipOn(page)).toHaveCount(0);
    if (process.env.ZLI_E2E_SHOTS) await page.screenshot({ path: `${process.env.ZLI_E2E_SHOTS}/after.png` });
  } finally {
    await closeDesktop(fixture);
  }
});

test("compacts a long chat by itself before its cache expires while another chat is open", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  const { repo, root } = await createGitFixture();
  const env = { ZLI_MOCK_COMPACTION: "native", ZLI_IDLE_COMPACT_AWAY_MS: "4000" };
  const fixture = await launchDesktop(repo, root, { env });
  try {
    const { page } = fixture;
    const startChat = async () => {
      await openNewAgentOptions(page);
      const dialog = page.getByRole("dialog", { name: "New agent" });
      await dialog.getByText("Codex", { exact: true }).click();
      await dialog.getByText("Chat", { exact: true }).click();
      await dialog.getByRole("button", { name: "Start agent" }).click();
    };
    await startChat();
    await sendChatMessage(page, "[long-away] explain this project");
    await expect(page.getByRole("button", { name: "Context: 24% used" })).toBeVisible();
    await startChat();
    await sendChatMessage(page, "something else");
    await expect(page.locator(".chat-log")).toContainText("Mock response: something else");
    // Past the shortened break, the runtime compacts the first chat without it being open.
    await expect
      .poll(
        () =>
          page.evaluate(async () => {
            const projection = await window.zli?.runtime.getProjection();
            const messages = projection?.messages ?? [];
            const first = messages.find((message) => message.text.includes("[long-away]"))?.threadId;
            const asked = messages.some(
              (message) => message.threadId === first && message.role === "user" && message.text.trim() === "/compact",
            );
            const status = projection?.threads.find((thread) => thread.threadId === first)?.status;
            return asked && status === "idle";
          }),
        { timeout: 30_000 },
      )
      .toBe(true);
    // The window draws from the same projection a moment later.
    await page.waitForTimeout(500);
    const row = page.locator("aside").getByText("[long-away] explain this project").first();
    await expect(page.locator("aside").getByText("Finished")).toHaveCount(0);
    if (process.env.ZLI_E2E_SHOTS) await page.screenshot({ path: `${process.env.ZLI_E2E_SHOTS}/away.png` });
    await row.click();
    await expect(page.getByText("Compacted 240k → 18k tokens")).toBeVisible();
    await expect(page.getByRole("button", { name: "Context: 2% used" })).toBeVisible();
    await expect(chipOn(page)).toHaveCount(0);
    if (process.env.ZLI_E2E_SHOTS) await page.screenshot({ path: `${process.env.ZLI_E2E_SHOTS}/back.png` });
  } finally {
    await closeDesktop(fixture);
  }
});

const chipOn = (page: Awaited<ReturnType<typeof launchDesktop>>["page"]) =>
  page.getByRole("button", { name: "Compact 240k tokens before sending" });
