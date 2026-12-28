import { mkdir, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { expect, type FrameLocator, type Page } from "@playwright/test";

export async function openMachines(page: Page) {
  await page.getByRole("button", { name: "Settings" }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("tab", { name: "Machines" }).click();
  return settings;
}

/** Pairs two running desktops and leaves the guest's Settings closed. */
export async function pairWithFullAccess(host: Page, guest: Page) {
  const sharing = await openMachines(host);
  await sharing.getByRole("switch", { name: /Allow paired ZLI desktops/u }).click();
  await sharing.getByRole("button", { name: "Create invitation" }).click();
  const invite = await sharing.getByTestId("peer-invite-code").innerText();
  const machines = await openMachines(guest);
  await machines.getByRole("button", { name: /Add a remote machine/u }).click();
  const form = guest.getByRole("dialog", { name: "Add a remote machine" });
  await form.getByText("ZLI desktop", { exact: true }).click();
  await form.locator("textarea").fill(invite);
  await form.getByRole("button", { name: "Request access" }).click();
  const request = sharing.locator(".peer-approval-card");
  await request.getByText(/full/iu).first().click();
  await request.getByRole("button", { name: "Approve access" }).click();
  await expect(form).toHaveCount(0);
  await guest.keyboard.press("Escape");
  await expect(machines).toHaveCount(0);
}

/** A Codex sign-in that names this person, so a test never reads the login of whoever runs it. */
export async function codexSignedInAs(root: string, email: string): Promise<{ CODEX_HOME: string }> {
  const dir = join(root, "codex-home");
  const claims = Buffer.from(JSON.stringify({ email })).toString("base64url");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "auth.json"), JSON.stringify({ tokens: { id_token: `e30.${claims}.x` } }));
  return { CODEX_HOME: dir };
}

/**
 * macOS looks for the keychain in the home folder. Without one there, sealing the pairing key opens a system prompt
 * that nobody answers, and the whole app waits for it.
 */
export async function linkMacKeychain(home: string): Promise<void> {
  if (process.platform !== "darwin") return;
  for (const [folder, entry] of [
    ["Library", "Keychains"],
    [join("Library", "Preferences"), "com.apple.security.plist"],
  ] as const) {
    await mkdir(join(home, folder), { recursive: true });
    await symlink(join(homedir(), folder, entry), join(home, folder, entry));
  }
}

/** The page of the machine shown beside this computer's chats. */
export const machinePage = (page: Page): FrameLocator => page.frameLocator("iframe.machine-frame");
