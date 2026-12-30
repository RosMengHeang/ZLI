import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { expect, type Page, test } from "@playwright/test";

import { closeDesktop, createGitFixture, type DesktopFixture, launchDesktop } from "./desktop-fixtures.js";
import { codexSignedInAs, machinePage, openMachines } from "./peer-fixtures.js";
import { sandboxService, standInModel } from "./sandbox-fixtures.js";

const run = promisify(execFile);
const shots = process.env.ZLI_E2E_SHOTS;
const shoot = async (page: Page, name: string) => {
  if (shots) await page.screenshot({ path: join(shots, `${name}.png`) });
};
const REPLY = "The cart total now adds the shipping cost.";

/** A small Node project with a lockfile, a script, and an .env, which is what ZLI reads the setup from. */
async function shopProject() {
  const fixture = await createGitFixture();
  const { repo } = fixture;
  const files = {
    "package.json": JSON.stringify({ name: "shop", version: "1.0.0", scripts: { test: "node --test" } }, null, 2),
    "package-lock.json": JSON.stringify({
      name: "shop",
      version: "1.0.0",
      lockfileVersion: 3,
      packages: { "": { name: "shop", version: "1.0.0" } },
    }),
    ".env.example": "PAYMENT_KEY=\n",
    ".gitignore": ".env\nnode_modules\n",
  };
  for (const [name, text] of Object.entries(files)) await writeFile(join(repo, name), text);
  await run("git", ["-C", repo, "add", "."]);
  await run("git", ["-C", repo, "commit", "--quiet", "-m", "shop"]);
  await run("git", ["-C", repo, "remote", "add", "origin", "https://github.com/example/shop.git"]);
  await writeFile(join(repo, ".env"), "PAYMENT_KEY=pay_test_1234\n");
  return fixture;
}

/** Answers yes to ZLI's own system dialogs and keeps what they said, and stands in for a missing keychain. */
async function answerDialogs({ app }: DesktopFixture) {
  await app.evaluate(({ dialog, safeStorage }) => {
    const said: string[] = [];
    Object.assign(globalThis, { zliSaid: said });
    dialog.showMessageBox = (async (...given: unknown[]) => {
      const options = given.at(-1) as { message?: string; detail?: string };
      said.push(`${options.message ?? ""}\n${options.detail ?? ""}`);
      return { response: 0, checkboxChecked: false };
    }) as typeof dialog.showMessageBox;
    safeStorage.isAsyncEncryptionAvailable = async () => true;
    safeStorage.getSelectedStorageBackend = () => "gnome_libsecret";
    safeStorage.encryptStringAsync = async (text) => Buffer.from(`sealed:${text}`);
    safeStorage.decryptStringAsync = async (sealed) => ({
      result: sealed.toString().slice("sealed:".length),
      shouldReEncrypt: false,
    });
  });
  return () => app.evaluate(() => (globalThis as unknown as { zliSaid: string[] }).zliSaid);
}

async function pickNewSandbox(page: Page) {
  await page.getByRole("button", { name: /^Pick where this chat runs/u }).click();
  await shoot(page, "sandbox-1-pick");
  await page.getByRole("option", { name: /^New sandbox/u }).click();
}

async function fillInOnce(page: Page) {
  const form = page.getByRole("dialog", { name: "New sandbox settings" });
  await expect(form.getByText("package-lock.json")).toBeVisible({ timeout: 30_000 });
  await shoot(page, "sandbox-2-form");
  await form.getByRole("button", { name: "Save", exact: true }).click();
  await expect(form.getByRole("alert")).toContainText("Paste your InstaBox API key to go on.");
  await form.getByLabel("InstaBox API key").fill("ibk_test_key_for_e2e");
  await form.getByLabel("Codex sign-in").fill("sk-test-key-for-e2e");
  await form.getByRole("region", { name: "Project setup" }).scrollIntoViewIfNeeded();
  await shoot(page, "sandbox-3-setup");
  await form.getByRole("button", { name: "Save", exact: true }).click();
  await expect(form).toHaveCount(0, { timeout: 30_000 });
}

test("a new sandbox that cannot be reached says so, and can be tried again without making another", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  test.setTimeout(150_000);
  const service = await sandboxService({ machines: false });
  const { repo, root } = await shopProject();
  const app = await launchDesktop(repo, root, {
    env: { INSTABOX_API_URL: service.url, ...(await codexSignedInAs(root, "me@example.com")) },
  });
  try {
    await answerDialogs(app);
    const { page } = app;
    await page.getByRole("button", { name: "New chat" }).click();
    await pickNewSandbox(page);
    await fillInOnce(page);
    const box = page.getByRole("textbox", { name: /^Message /u });
    await box.fill("Add shipping to the cart total");
    await box.press("Enter");
    const card = page.getByRole("region", { name: "Sandbox for Add shipping to the cart total" });
    await expect(card.getByRole("alert")).toBeVisible({ timeout: 90_000 });
    await shoot(page, "sandbox-failed");
    expect(service.boxes).toHaveLength(1);
    service.sshDelayMs = 5_000;
    await card.getByRole("button", { name: "Try again" }).click();
    await expect(card.getByRole("alert")).toHaveCount(0);
    await card.getByRole("button", { name: "Stop" }).click();
    await expect(card.getByRole("status")).toContainText("Stopped", { timeout: 60_000 });
    expect(service.boxes).toHaveLength(1);
    await card.getByRole("button", { name: "Dismiss sandbox notice" }).click();
    await expect(card).toHaveCount(0);
  } finally {
    await closeDesktop(app);
    await service.close();
  }
});

test("settings for new sandboxes can be saved, changed, and taken away again", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  test.setTimeout(120_000);
  const service = await sandboxService({ machines: false });
  const { repo, root } = await shopProject();
  const app = await launchDesktop(repo, root, {
    env: { INSTABOX_API_URL: service.url, ...(await codexSignedInAs(root, "me@example.com")) },
  });
  try {
    await answerDialogs(app);
    const { page } = app;
    const settings = await openMachines(page);
    const saved = settings.getByRole("list", { name: "New sandboxes" });
    await saved.getByRole("button", { name: "Set up" }).click();
    const form = page.getByRole("dialog", { name: "New sandbox settings" });
    await form.getByLabel("InstaBox API key").fill("ibk_test_key_for_e2e");
    await form.getByRole("button", { name: /^Agent/u }).click();
    await page.getByRole("option", { name: "Codex" }).click();
    await form.getByLabel("Codex sign-in").fill("sk-test-key-for-e2e");
    await form.getByRole("button", { name: "Save", exact: true }).click();
    await expect(form).toHaveCount(0);
    await expect(saved).toContainText("ends in -e2e");
    const keep = settings.getByRole("switch", { name: /Keep a copy of the first sandbox/u });
    await keep.click();
    await expect(keep).not.toBeChecked();
    await saved.getByRole("button", { name: "Remove" }).click();
    await expect(saved).not.toContainText("ends in -e2e");
    await page.keyboard.press("Escape");

    // The same form from a new chat has the project's part, and remembers what is saved.
    await page.getByRole("button", { name: "New chat" }).click();
    const place = page.getByRole("button", { name: /^Pick where this chat runs/u });
    await place.click();
    await page.getByRole("option", { name: "Sandbox settings" }).click();
    await expect(form).toContainText("API key saved");
    await form.getByLabel("I'll sign in on each sandbox myself").check();
    await expect(form.getByLabel("Codex sign-in")).toBeDisabled();
    await form.getByLabel("Use the value from .env on this computer").check();
    await expect(form.getByLabel("Value of PAYMENT_KEY")).toBeDisabled();
    await form.getByRole("button", { name: "Add secret" }).click();
    await form.getByLabel("Name of secret 2").fill("not a name");
    await form.getByLabel("Value of not a name").fill("x");
    await form.getByRole("button", { name: "Save", exact: true }).click();
    await expect(form.getByRole("alert")).toBeVisible();
    await form.getByRole("button", { name: "Remove not a name" }).click();
    await page.emulateMedia({ colorScheme: "dark" });
    await page.evaluate(() => {
      document.documentElement.dataset.theme = "dark";
    });
    await page.setViewportSize({ width: 640, height: 700 });
    const wide = await form.evaluate((element) =>
      [element, ...element.querySelectorAll(".dialog-body")].some((part) => part.scrollWidth > part.clientWidth + 1),
    );
    expect(wide).toBe(false);
    await shoot(page, "sandbox-narrow-dark");
    await page.setViewportSize({ width: 1440, height: 900 });
    await form.getByRole("button", { name: "Save", exact: true }).click();
    await expect(form).toHaveCount(0);
    await place.click();
    await page.getByRole("option", { name: /^New sandbox/u }).click();
    await expect(place).toContainText("New sandbox");
    await expect(form).toHaveCount(0);
    await place.click();
    await page.getByRole("option", { name: /^This computer/u }).click();
    await expect(place).toContainText("Local");
    expect(service.boxes).toHaveLength(0);
  } finally {
    await closeDesktop(app);
    await service.close();
  }
});

test("a message starts a chat on its own sandbox, and the next one starts from a copy", async () => {
  test.skip(process.env.ZLI_E2E_DOCKER !== "1", "Needs Docker, the Linux terminal add-on, and the npm registry.");
  test.setTimeout(600_000);
  if (shots) await mkdir(shots, { recursive: true });
  const model = await standInModel(REPLY);
  const config = [
    'model_provider = "standin"',
    "[model_providers.standin]",
    'name = "Stand-in"',
    `base_url = "http://host.docker.internal:${model.port}/v1"`,
    'wire_api = "responses"',
  ].join("\n");
  const service = await sandboxService({
    machines: true,
    prepare: `mkdir -p ~/.codex && printf '%s\\n' '${config}' > ~/.codex/config.toml`,
  });
  const { repo, root } = await shopProject();
  const app = await launchDesktop(repo, root, {
    env: { INSTABOX_API_URL: service.url, ...(await codexSignedInAs(root, "me@example.com")) },
  });
  try {
    const said = await answerDialogs(app);
    const { page } = app;
    await page.getByRole("button", { name: "New chat" }).click();
    await pickNewSandbox(page);
    await fillInOnce(page);
    const box = page.getByRole("textbox", { name: /^Message /u });
    await box.fill("Add shipping to the cart total");
    await shoot(page, "sandbox-4-ready");
    await box.press("Enter");
    const card = page.getByRole("region", { name: "Sandbox for Add shipping to the cart total" });
    const status = card.getByRole("status");
    await expect(status).toContainText("1 of 6");
    await shoot(page, "sandbox-5-making");
    await expect(status).toContainText("Installing the agent", { timeout: 180_000 });
    await shoot(page, "sandbox-6-agent");
    await expect(page.locator("iframe.machine-frame")).toBeVisible({ timeout: 360_000 });
    const there = machinePage(page);
    await expect(there.locator(".chat-log").getByText(REPLY)).toBeVisible({ timeout: 90_000 });
    await shoot(page, "sandbox-7-chat");
    expect(service.calls).toContain("POST /v1/machines/m1/snapshots");
    expect(model.asked.at(-1)).toContain("Add shipping to the cart total");

    // The second chat asks nothing, and its machine comes from the copy with Codex already on it.
    await page.getByRole("button", { name: "New chat" }).click();
    await page.getByRole("button", { name: /^Pick where this chat runs/u }).click();
    await page.getByRole("option", { name: /^New sandbox/u }).click();
    await expect(page.getByRole("dialog", { name: "New sandbox settings" })).toHaveCount(0);
    await box.fill("Show the total in euros");
    await box.press("Enter");
    const next = page.getByRole("region", { name: "Sandbox for Show the total in euros" });
    await expect(next).toBeVisible();
    await box.fill("I am still writing here");
    await expect(next.getByRole("status")).toContainText("The chat is running", { timeout: 240_000 });
    // It does not take the page away from someone who is typing.
    await expect(box).toHaveValue("I am still writing here");
    await shoot(page, "sandbox-8-second");
    expect(service.boxes[1]?.from).toContain("-copy-1");
    await next.getByRole("button", { name: "Open the chat" }).click();
    await expect(there.locator(".chat-log").getByText(REPLY)).toBeVisible({ timeout: 60_000 });
    const settings = await openMachines(page);
    await expect(settings.getByText("Saved sandbox with Codex")).toBeVisible();
    await settings.getByRole("list", { name: "New sandboxes" }).scrollIntoViewIfNeeded();
    await shoot(page, "sandbox-9-settings");
    expect((await said()).filter((text) => /billed/u.test(text))).toHaveLength(1);
    if (shots) await writeFile(join(shots, "dialogs.txt"), (await said()).join("\n---\n"));
  } finally {
    await closeDesktop(app);
    await service.close();
    await model.close();
  }
});
