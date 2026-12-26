import { rename } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { closeDesktop, createGitFixture, launchDesktop } from "./desktop-fixtures.js";
import { machinePage, openMachines } from "./peer-fixtures.js";

test("two desktops require approval and disconnect on revocation", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1");
  const a = await createGitFixture();
  const b = await createGitFixture();
  const shared = join(a.root, "shared-repo");
  await rename(a.repo, shared);
  const host = await launchDesktop(shared, a.root);
  try {
    const guest = await launchDesktop(b.repo, b.root);
    try {
      const sharing = await openMachines(host.page);
      await sharing.getByRole("switch", { name: /Allow paired ZLI desktops/u }).click();
      await sharing.getByRole("button", { name: "Create invitation" }).click();
      const invite = await sharing.getByTestId("peer-invite-code").innerText();
      const machines = await openMachines(guest.page);
      await machines.getByRole("button", { name: /Add a remote machine/u }).click();
      const form = guest.page.getByRole("dialog", { name: "Add a remote machine" });
      await form.getByText("ZLI desktop", { exact: true }).click();
      await form.locator("textarea").fill(invite);
      await form.getByRole("button", { name: "Request access" }).click();
      const request = sharing.locator(".peer-approval-card");
      await request.getByText("Read only", { exact: true }).click();
      await expect(form).toBeVisible();
      await request.getByRole("button", { name: "Approve access" }).click();
      await expect(form).toHaveCount(0);
      const row = machines
        .getByRole("list", { name: "Machines" })
        .getByRole("listitem")
        .filter({ hasText: "Read-only" });
      await expect(row).toContainText("Connected");
      await row.getByRole("button", { name: "Show", exact: true }).click();
      await expect(machines).toHaveCount(0);
      const there = machinePage(guest.page);
      const start = there.getByRole("textbox", { name: "Start a chat" });
      await expect(start).toHaveAttribute("placeholder", /shared-repo/u);
      // The keyboard goes to the machine's page once something in it was clicked.
      await start.click();
      await guest.page.keyboard.press("Control+K");
      await there.getByRole("textbox", { name: "Search commands" }).fill("New agent with options");
      await guest.page.keyboard.press("Enter");
      const dialog = there.getByRole("dialog", { name: "New agent" });
      await expect(dialog).toContainText("read-only access");
      await expect(dialog.getByRole("button", { name: "Start agent", exact: true })).toBeDisabled();
      await dialog.press("Escape");
      await expect(dialog).toHaveCount(0);
      await openMachines(guest.page);
      await sharing.getByRole("button", { name: "Revoke", exact: true }).click();
      await expect(row).toContainText("Access revoked");
    } finally {
      await closeDesktop(guest);
    }
  } finally {
    await closeDesktop(host);
  }
});
