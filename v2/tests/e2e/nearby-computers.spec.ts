import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import { expect, type Page, test } from "@playwright/test";

import { closeDesktop, createGitFixture, type DesktopFixture, freePort, launchDesktop } from "./desktop-fixtures.js";
import { openMachines } from "./peer-fixtures.js";

const shots = process.env.ZLI_E2E_SHOTS;
const shoot = async (page: Page, name: string) => {
  if (shots) await page.screenshot({ path: join(shots, `${name}.png`) });
};

test("a computer on the network is found, asked with a matching code, and allowed once", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  test.setTimeout(150_000);
  if (shots) await mkdir(shots, { recursive: true });
  const env = { ZLI_TEST_NEARBY_PORT: String(await freePort()) };
  const [a, b] = await Promise.all([createGitFixture(), createGitFixture()]);
  let host: DesktopFixture | undefined;
  let guest: DesktopFixture | undefined;
  try {
    host = await launchDesktop(a.repo, a.root, { env });
    guest = await launchDesktop(b.repo, b.root, { env });
    const { page } = guest;
    const machines = await openMachines(page);
    await expect(machines.getByText("No other computer found.", { exact: false })).toBeVisible({ timeout: 15_000 });
    await shoot(page, "nearby-0-none");

    const sharing = await openMachines(host.page);
    await sharing.getByRole("switch", { name: /Allow paired ZLI desktops/u }).click();
    await host.page.keyboard.press("Escape");
    await expect(sharing).toHaveCount(0);

    const found = machines.getByRole("list", { name: "Computers on this network" });
    await expect(found.getByRole("listitem")).toHaveCount(1, { timeout: 20_000 });
    await found.scrollIntoViewIfNeeded();
    await shoot(page, "nearby-1-found");
    const ask = page.getByRole("dialog", { name: /^Connect to/u });
    const notice = host.page.getByRole("status").filter({ hasText: "asks to connect to this computer" });
    // From a new chat's place menu, where the person says the codes differ. The request goes away over there.
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "New chat" }).click();
    await page.getByRole("button", { name: /^Pick where this chat runs/u }).click();
    await expect(page.getByRole("option", { name: /Connect/u })).toBeVisible({ timeout: 15_000 });
    await shoot(page, "nearby-0-menu");
    await page.getByRole("option", { name: /Connect/u }).click();
    await expect(notice).toBeVisible({ timeout: 15_000 });
    await ask.getByRole("button", { name: "They differ" }).click();
    await expect(ask).toHaveCount(0);
    await expect(notice).toHaveCount(0, { timeout: 15_000 });
    // Asked again and declined over there.
    await openMachines(page);
    await found.getByRole("button", { name: "Connect" }).click();
    await notice.getByRole("button", { name: "Review" }).click();
    await host.page.locator(".peer-approval-card").getByRole("button", { name: "Decline" }).click();
    await expect(ask.getByRole("alert")).toBeVisible({ timeout: 15_000 });
    await host.page.keyboard.press("Escape");
    await ask.getByRole("button", { name: "Ask again" }).click();
    const code = (await ask.locator(".pair-code").innerText()).replace(/\s/gu, "");
    expect(code).toMatch(/^\d{6}$/u);
    await shoot(page, "nearby-2-code");

    await expect(notice).toContainText(`${code.slice(0, 3)} ${code.slice(3)}`);
    await shoot(host.page, "nearby-3-notice");
    await notice.getByRole("button", { name: "Review" }).click();
    const card = host.page.locator(".peer-approval-card");
    expect((await card.locator(".pair-code").innerText()).replace(/\s/gu, "")).toBe(code);
    await card.getByText(/full/iu).first().click();
    await card.scrollIntoViewIfNeeded();
    await shoot(host.page, "nearby-4-allow");
    await ask.getByRole("button", { name: "The codes match" }).click();
    await card.getByRole("button", { name: "Approve access" }).click();
    await expect(ask).toHaveCount(0, { timeout: 30_000 });
    await expect(machines.getByRole("list", { name: "Machines" })).toContainText("Connected", { timeout: 30_000 });
    await expect(machines.getByText("already in your list", { exact: false })).toBeVisible({ timeout: 15_000 });
    await machines.getByRole("list", { name: "Machines" }).scrollIntoViewIfNeeded();
    await shoot(page, "nearby-5-connected");
  } finally {
    await Promise.all([guest, host].map((app) => app && closeDesktop(app)));
  }
});
