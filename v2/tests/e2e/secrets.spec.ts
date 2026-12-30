import { execFile } from "node:child_process";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { expect, test } from "@playwright/test";

import {
  closeDesktop,
  createGitFixture,
  type DesktopFixture,
  launchDesktop,
  openNewAgentOptions,
  sendChatMessage,
  V2_ROOT,
} from "./desktop-fixtures.js";

const SECRET = "sk_test_e2e_51Hq$x/Zz";
const PASTED = ["ghp", "aB3dE5fG7hJ9kL2mN4pQ6rS8tU1vW3xY5zA7"].join("_");

test("asks for a secret on a card, and lets commands use it without showing it or keeping it in the clear", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  test.skip(process.platform === "linux", "Linux runners have no system keychain, so ZLI refuses to save secrets.");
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
    // The turn stays open, as it does while an agent calls a tool.
    await sendChatMessage(page, "[hold] run the webhook tests");
    await expect(page.getByRole("button", { name: "Stop Codex" })).toBeVisible({ timeout: 30_000 });

    const worktree = await page.evaluate(async () => {
      const projection = await window.zli?.runtime.getProjection();
      const thread = projection?.threads[0];
      return projection?.worktrees.find((entry) => entry.worktreeId === thread?.worktreeId);
    });
    const folder = worktree?.path ?? "";
    await writeFile(join(folder, ".gitignore"), ".env.local\n");
    const controlFile = join(root, "runtime.sqlite.browser-control.json");
    const control = JSON.parse(await readFile(controlFile, "utf8")) as { port: number; token: string };
    const asked = await fetch(`http://127.0.0.1:${control.port}/v1/secretrequest`, {
      method: "POST",
      headers: { authorization: `Bearer ${control.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        cwd: folder,
        name: "STRIPE_API_KEY",
        reason: "To run the checkout webhook tests against Stripe's test mode.",
        url: "https://dashboard.stripe.com/test/apikeys",
        env_file: ".env.local",
      }),
    });
    expect(await asked.json()).toMatchObject({ ok: true, result: { asked: true } });

    const card = page.getByRole("region", { name: "Secret request" });
    await expect(card).toBeVisible();
    const field = card.getByRole("textbox", { name: "STRIPE_API_KEY" });
    await field.fill(SECRET);
    expect(await field.evaluate((element) => getComputedStyle(element).getPropertyValue("-webkit-text-security"))).toBe(
      "disc",
    );
    if (process.env.ZLI_SECRET_SHOTS) await card.screenshot({ path: join(process.env.ZLI_SECRET_SHOTS, "card.png") });
    await card.getByRole("button", { name: "Save secret" }).click();
    await expect(card).toHaveCount(0);

    const ref = await page.evaluate(async () => {
      const projection = await window.zli?.runtime.getProjection();
      const texts = [...(projection?.messages ?? []), ...(projection?.queuedMessages ?? [])].map(({ text }) => text);
      return /STRIPE_API_KEY:[\w-]{22}/u.exec(texts.join("\n"))?.[0] ?? "";
    });
    expect(ref).not.toBe("");
    // Even with the code, a page in ZLI's window cannot read the value.
    const fromPage = await page.evaluate(
      (code) =>
        window.zli?.runtime
          .dispatch({
            protocolVersion: 1,
            commandId: crypto.randomUUID(),
            command: { type: "secrets.read", projectId: crypto.randomUUID(), refs: [code] },
          })
          .then(JSON.stringify, String),
      ref,
    );
    expect(fromPage).toContain("cannot read secrets");
    const zli = (...args: string[]) =>
      promisify(execFile)(process.execPath, [join(V2_ROOT, "apps/desktop/dist/zli.js"), ...args], {
        cwd: folder,
        env: {
          ...process.env,
          ZLI_BROWSER_CONTROL_FILE: controlFile,
          ZLI_WORKTREE_ID: worktree?.worktreeId,
          ZLI_AGENT_PROOF: undefined,
        },
      });
    const print = "console.log(process.env.STRIPE_API_KEY.length + ' ' + process.env.STRIPE_API_KEY)";
    const ran = await zli("secret", "run", ref, "--", process.execPath, "-e", print);
    expect(ran.stdout).toBe(`${SECRET.length} [STRIPE_API_KEY hidden]\n`);
    const guess = `STRIPE_API_KEY:${"A".repeat(22)}`;
    await expect(zli("secret", "run", guess, "--", "node", "-v")).rejects.toThrow("Ask again with request_secret");

    // A key pasted into the message box is held back, saved, and its code goes in the message instead.
    const box = page.getByRole("textbox", { name: "Message Codex" });
    await box.evaluate((element, text) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", text);
      element.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }));
    }, `check ${PASTED} works`);
    const held = page.getByRole("region", { name: "Your paste has a secret in it" });
    await expect(held).toBeVisible();
    await expect(box).toHaveValue("");
    if (process.env.ZLI_SECRET_SHOTS)
      await page.locator(".composer-shell").screenshot({ path: join(process.env.ZLI_SECRET_SHOTS, "paste.png") });
    await held.getByRole("button", { name: "Save secret" }).click();
    await expect(box).toHaveValue(/^check \[GITHUB_TOKEN is saved in ZLI\..* works$/u);
    const pastedRef = /GITHUB_TOKEN:[\w-]{22}/u.exec(await box.inputValue())?.[0] ?? "";
    const used = await zli("secret", "run", pastedRef, "--", process.execPath, "-p", "process.env.GITHUB_TOKEN");
    expect(used.stdout).toBe("[GITHUB_TOKEN hidden]\n");
    await box.press("Enter");
    await expect(box).toHaveValue("");

    // Nothing ZLI keeps, the database, its log and the page's own storage included, holds the value.
    const unread: string[] = [];
    const read: string[] = [];
    for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const path = join(entry.parentPath, entry.name);
      const contents = await readFile(path).catch(() => undefined);
      if (!contents) {
        unread.push(entry.name);
        continue;
      }
      read.push(entry.name);
      for (const secret of [SECRET, PASTED])
        for (const encoding of ["utf8", "utf16le"] as const)
          expect(contents.includes(Buffer.from(secret, encoding)), `${path} ${encoding}`).toBe(false);
    }
    expect(read).toEqual(expect.arrayContaining(["runtime.sqlite", "runtime.sqlite-wal", "agent-secrets.json"]));
    // The browser engine keeps a few of its own files locked while it runs. None of ZLI's may go unchecked.
    test.info().annotations.push({ type: "unread", description: unread.join(", ") });
    expect(unread.filter((name) => /sqlite|\.json|\.log$|secret/u.test(name))).toEqual([]);
    await zli("secret", "write", ref);
    expect(await readFile(join(folder, ".env.local"), "utf8")).toBe(`STRIPE_API_KEY='${SECRET}'\n`);

    await page.getByRole("button", { name: "Settings" }).click();
    const settings = page.getByRole("dialog", { name: "Settings" });
    await settings.getByRole("tab", { name: "Agents", exact: true }).click();
    const remove = settings.getByRole("button", { name: "Delete STRIPE_API_KEY" });
    await remove.scrollIntoViewIfNeeded();
    if (process.env.ZLI_SECRET_SHOTS)
      await settings.screenshot({ path: join(process.env.ZLI_SECRET_SHOTS, "settings.png") });
    await remove.click();
    await settings.getByRole("button", { name: "Delete GITHUB_TOKEN" }).click();
    await expect(settings.getByText("No secrets saved.")).toBeVisible();
    await expect(zli("secret", "run", ref, "--", "node", "-v")).rejects.toThrow("Ask again with request_secret");
  } finally {
    if (fixture) await closeDesktop(fixture);
  }
});
