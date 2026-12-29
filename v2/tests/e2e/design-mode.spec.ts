import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { promisify } from "node:util";

import { expect, test } from "@playwright/test";

import {
  closeDesktop,
  createGitFixture,
  type DesktopFixture,
  launchDesktop,
  openBrowserPage,
  openCreateWorktree,
  openNewAgentOptions,
  openSubAgent,
  togglePanel,
  V2_ROOT,
  waitForWorktreeReady,
} from "./desktop-fixtures.js";

const execFileAsync = promisify(execFile);

const PAGE = [
  "<!doctype html><title>Design fixture</title>",
  '<body style="margin: 0">',
  '<main style="padding: 24px">',
  '<h1 class="hero-title" style="margin: 0 0 12px">Checkout</h1>',
  '<button id="pay" autofocus style="padding: 8px 16px" onclick="document.title = \'clicked\'">Pay now</button>',
  '<section style="height: 600px"><p style="position: absolute; top: 300px; margin: 0">Terms</p></section>',
  "</main>",
  // Keeps focus inside itself the way modal popups do.
  "<script>",
  "const popup = document.querySelector('main'); let last = document.querySelector('#pay');",
  "document.addEventListener('focusin', (event) => { if (popup.contains(event.target)) last = event.target; else last.focus(); });",
  "document.addEventListener('focusout', (event) => { if (event.relatedTarget && !popup.contains(event.relatedTarget)) last.focus(); });",
  "</script>",
  "</body>",
].join("");

test("annotates the page, sends the annotations to a chat agent in one message, then to one in another worktree", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  const { root, repo } = await createGitFixture();
  const zli = async (args: string[]): Promise<{ code: number; stdout: string; stderr: string }> => {
    try {
      const { stdout, stderr } = await execFileAsync(
        process.execPath,
        [join(V2_ROOT, "apps/desktop/dist/zli.js"), ...args],
        {
          env: {
            ...process.env,
            ZLI_BROWSER_CONTROL_FILE: join(root, "runtime.sqlite.browser-control.json"),
            ZLI_WORKTREE_ID: undefined,
          },
          timeout: 120_000,
        },
      );
      return { code: 0, stdout, stderr };
    } catch (error) {
      const failed = error as { code?: number; stdout?: string; stderr?: string };
      return { code: failed.code ?? 1, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" };
    }
  };
  let fixture: DesktopFixture | undefined;
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(PAGE);
  });
  try {
    const port = await listen(server);
    const pageUrl = `http://127.0.0.1:${port}/`;
    fixture = await launchDesktop(repo, root, { severalChats: true });
    const page = fixture.page;
    await openCreateWorktree(page);
    const createWorktree = page.getByRole("dialog", { name: "Create worktree" });
    await createWorktree.getByLabel("Branch").fill("design");
    await createWorktree.getByRole("button", { name: "Create worktree" }).click();
    await waitForWorktreeReady(page, "design");
    // The design worktree's chat: its row names the branch once the agent is in it.
    const worktree = page.getByRole("button", { name: /design/iu }).first();

    await openNewAgentOptions(page);
    const newAgent = page.getByRole("dialog", { name: "New agent" });
    await newAgent.getByText("Codex", { exact: true }).click();
    await newAgent.getByText("Chat", { exact: true }).click();
    await newAgent.getByRole("button", { name: "Start agent" }).click();
    await expect(page.getByRole("textbox", { name: "Message Codex" })).toBeEnabled({ timeout: 20_000 });
    if (!(await page.getByRole("complementary", { name: "Browser panel" }).isVisible()))
      await togglePanel(page, "Browser");
    await openBrowserPage(fixture.app, page, pageUrl, "Design fixture");
    const browserTabId = await page.evaluate(async () => {
      const projection = await window.zli?.runtime.getProjection();
      return projection?.browserTabs.at(-1)?.browserTabId;
    });
    if (!browserTabId) throw new Error("The browser tab was not projected to the renderer.");
    // Trusted clicks in the page, the same input a person's mouse produces.
    const clickInPage = (selector: string) =>
      page.evaluate(async (input) => window.zli?.browser.click(input), { browserTabId, selector });
    type GuestInput =
      | { text: string }
      | { key: string }
      | { mouse: "mouseDown" | "mouseUp" | "mouseMove"; x: number; y: number };
    const inPage = (inputs: GuestInput[]) =>
      fixture?.app.evaluate(
        async ({ webContents }, { url, inputs }) => {
          const guest = webContents.getAllWebContents().find((candidate) => candidate.getURL().startsWith(url));
          if (!guest) throw new Error("The page's web contents were not found.");
          guest.focus();
          for (const input of inputs) {
            if ("text" in input) await guest.insertText(input.text);
            else if ("key" in input) {
              guest.sendInputEvent({ type: "keyDown", keyCode: input.key });
              guest.sendInputEvent({ type: "keyUp", keyCode: input.key });
            } else guest.sendInputEvent({ type: input.mouse, x: input.x, y: input.y, button: "left", clickCount: 1 });
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
        },
        { url: pageUrl, inputs },
      );
    // The note card opens next to the pick with its text box focused; Return saves it.
    const writeNote = (note: string) => inPage([{ text: note }, { key: "Enter" }]);

    const annotate = page.getByRole("button", { name: "Annotate", exact: true });
    await annotate.click();
    await expect(annotate).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByRole("status").filter({ hasText: "Click or drag" })).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Browser URL" })).toHaveCount(0);

    // Exact, because the chat that receives the message is a region named after it.
    const panel = page.getByRole("region", { name: "Annotations", exact: true });
    await clickInPage("#pay");
    await expect(panel).toContainText("1 annotation", { timeout: 15_000 });
    await expect(panel).toContainText('<button> "Pay now"');
    await expect(panel.getByRole("img", { name: /Screenshot of annotation 1/u })).toBeVisible();
    await expect(page.getByRole("status").filter({ hasText: "Return to save" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Send 1 annotation" })).toBeDisabled();
    await writeNote("Make the pay button green.");
    await expect(panel).toContainText("Make the pay button green.");
    await expect(page.getByRole("button", { name: "Send 1 annotation" })).toBeEnabled();
    // Annotate stays on after a pick, and the page never saw the click.
    await expect(annotate).toHaveAttribute("aria-pressed", "true");
    // Clicking something else while the note is still empty moves the pick there.
    // This one is in view, so the page does not scroll, and its note stays clear of the heading.
    await clickInPage("section p");
    await expect(panel).toContainText('<p> "Terms"', { timeout: 15_000 });
    await clickInPage("h1");
    await expect(panel).toContainText('<h1> "Checkout"', { timeout: 15_000 });
    await expect(panel).toContainText("2 annotations");
    await writeNote("Bigger, tighter.");
    await expect(panel).toContainText("Bigger, tighter.");
    const title = await page.evaluate(
      async (tabId) => (await window.zli?.browser.snapshot(tabId)) as { title?: string } | undefined,
      browserTabId,
    );
    expect(title?.title).toBe("Design fixture");

    // A drag over empty space marks a region and opens its note.
    const drag: GuestInput[] = [
      { mouse: "mouseMove", x: 40, y: 160 },
      { mouse: "mouseDown", x: 40, y: 160 },
    ];
    for (let step = 1; step <= 10; step += 1) drag.push({ mouse: "mouseMove", x: 40 + step * 18, y: 160 + step * 10 });
    drag.push({ mouse: "mouseUp", x: 220, y: 260 });
    await inPage(drag);
    await expect(page.getByRole("status").filter({ hasText: "Draw on the area" })).toBeVisible();
    await writeNote("Add a signup card here.");
    await expect(panel).toContainText("3 annotations", { timeout: 15_000 });
    await expect(panel).toContainText("Region");
    const send = page.getByRole("button", { name: "Send 3 annotations" });
    await expect(send).toBeEnabled();

    // The device size preview still works while annotating.
    await page.getByRole("button", { name: "Device size" }).click();
    await expect(page.getByRole("button", { name: "Fit panel" })).toBeVisible();
    await expect(annotate).toHaveAttribute("aria-pressed", "true");
    await page.getByRole("button", { name: "Fit panel" }).click();

    // Escape leaves Annotate but keeps the annotations for sending.
    await page.keyboard.press("Escape");
    await expect(annotate).toHaveAttribute("aria-pressed", "false");
    await expect(page.getByRole("textbox", { name: "Browser URL" })).toBeVisible();
    await expect(panel).toContainText("Turn on Annotate to edit notes on the page.");
    await expect(panel).toContainText("3 annotations");
    // Shift+click opens the message to read first; a plain click sends to the only agent.
    await send.click({ modifiers: ["Shift"] });
    const dialog = page.getByRole("dialog", { name: "Send annotations" });
    await expect(dialog.locator(".choice-detail")).toHaveText(/Codex chat/u);
    const preview = dialog.getByLabel("Message preview");
    await expect(preview).toContainText(
      `Please apply these 3 design annotations I made in the ZLI browser panel on ${pageUrl}`,
    );
    await expect(preview).toContainText("Selector: `#pay`");
    await expect(preview).toContainText("Instruction: Make the pay button green.");
    await expect(preview).toContainText("Instruction: Bigger, tighter.");
    await expect(preview).toContainText("### Annotation 3: Region");
    await expect(preview).toContainText("Instruction: Add a signup card here.");
    await expect(preview).toContainText("region-3.png (attached)");
    await expect(preview).toContainText('<button id="pay"');
    await expect(dialog).toContainText("with 3 images");
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(panel).toContainText("3 annotations");

    await send.click();
    await expect(dialog).toHaveCount(0);
    const sent = page.getByRole("status").filter({ hasText: "Sent to Codex." });
    await expect(sent).toBeVisible();
    await expect(sent.getByRole("button", { name: "Show", exact: true })).toBeVisible();

    await expect(
      page.locator(".chat-log").getByText(/Mock response: Please apply these 3 design annotations/u),
    ).toBeVisible({
      timeout: 20_000,
    });
    // Pictures sent with a message show as thumbnails that open full size.
    await expect(page.getByRole("button", { name: "Open element-1.png" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Open region-3.png" })).toBeVisible();
    await expect(panel).toHaveCount(0);

    // An agent in another worktree of the project can take the next annotations once it is picked.
    const designPath = await page.evaluate(async () => {
      const projection = await window.zli?.runtime.getProjection();
      return projection?.worktrees.find((candidate) => candidate.branch === "design")?.path ?? "";
    });
    const started = await zli([
      "start",
      "codex",
      "Wait for the page.",
      "--name",
      "Helper",
      "--branch",
      "cheap",
      "--cwd",
      designPath,
    ]);
    expect(started.stderr).toBe("");
    // The helper runs beside its starter and opens from the menu of its starter's row in the sidebar.
    await openSubAgent(page, page.locator(".sidebar-project .session-entry").first(), "Open Helper");
    await expect(
      page
        .locator(".chat-log")
        .getByText(/^Mock response/u)
        .first(),
    ).toBeVisible({ timeout: 20_000 });
    await worktree.click();
    await expect(page.getByRole("heading", { name: "Design fixture" })).toBeVisible();

    await annotate.click();
    await expect(annotate).toHaveAttribute("aria-pressed", "true");
    await clickInPage("#pay");
    await expect(panel).toContainText("1 annotation", { timeout: 15_000 });
    await writeNote("Make the pay button blue.");
    await expect(panel).toContainText("Make the pay button blue.");
    await page.getByRole("button", { name: "Choose agent" }).click();
    const menu = page.getByRole("menu", { name: "Send to" });
    await expect(menu.getByRole("group", { name: "design (this worktree)" })).toBeVisible();
    await expect(menu.getByRole("group", { name: "cheap", exact: true })).toBeVisible();
    await menu.getByRole("menuitem", { name: "Edit message before sending…" }).click();
    await expect(dialog).toContainText("to an agent in this project");
    await dialog.getByRole("group", { name: "cheap", exact: true }).locator(".choice-card").click();
    await expect(dialog.getByRole("status").filter({ hasText: "Codex works on cheap." })).toContainText(
      "The page was annotated on design.",
    );
    await expect(preview).toContainText(
      `This annotation was made in the browser of another worktree, design at ${designPath}, on ${pageUrl}.`,
    );
    await expect(preview).toContainText("You work on cheap");
    await dialog.getByRole("button", { name: "Send", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    const sentElsewhere = page.getByRole("status").filter({ hasText: "Sent to Codex on cheap." });
    await expect(sentElsewhere).toBeVisible();
    await expect(panel).toHaveCount(0);
    // The helper answered; its chat is read through zli so the panels stay on design.
    const helperId = (JSON.parse(started.stdout) as { agent: { id: string } }).agent.id;
    await expect
      .poll(async () => (await zli(["read", helperId, "--cwd", designPath])).stdout, { timeout: 20_000 })
      .toContain("Mock response: This annotation was made in the browser of another worktree");
    // The browser stays on design until Show brings the agent forward, which moves the panels to its worktree.
    await expect(page.getByRole("heading", { name: "Design fixture" })).toBeVisible();
    await sentElsewhere.getByRole("button", { name: "Show", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Design fixture" })).toHaveCount(0);
  } finally {
    if (fixture) await closeDesktop(fixture);
    server.close();
  }
});

async function listen(server: Server): Promise<number> {
  return new Promise((resolvePort, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("The page server did not bind."));
        return;
      }
      resolvePort(address.port);
    });
  });
}
