import { expect, type Page, test } from "@playwright/test";

import {
  closeDesktop,
  createGitFixture,
  type DesktopFixture,
  launchDesktop,
  openNewAgentOptions,
  sendChatMessage,
} from "./desktop-fixtures.js";

async function startHeldChat(page: Page): Promise<string> {
  await openNewAgentOptions(page);
  const newAgent = page.getByRole("dialog", { name: "New agent" });
  await newAgent.getByText("Codex", { exact: true }).click();
  await newAgent.getByText("Chat", { exact: true }).click();
  await newAgent.getByRole("button", { name: "Start agent" }).click();
  // [hold] keeps the turn running until something stops it.
  await sendChatMessage(page, "[hold] keep working");
  await expect(page.getByRole("button", { name: "Stop Codex" })).toBeVisible({ timeout: 30_000 });
  return page.evaluate(async () => (await window.zli?.runtime.getProjection())?.threads.at(-1)?.threadId ?? "");
}

const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

test("carries out a switch a phone asked for, across a reload, with the queued and held messages and files", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  const { root, repo } = await createGitFixture();
  let fixture: DesktopFixture | undefined;
  try {
    fixture = await launchDesktop(repo, root);
    const page = fixture.page;
    const threadId = await startHeldChat(page);
    // What the gateway hands the window once a paired phone sent it.
    const ask = (action: Record<string, unknown>) =>
      fixture?.app.evaluate(
        ({ BrowserWindow }, request) => {
          BrowserWindow.getAllWindows()[0]?.webContents.send("zli:switches:request", request);
        },
        { requestId: 1, action },
      );

    // The mock runtime runs one agent, so the switch goes to a fresh Codex.
    await ask({ action: "set", change: { threadId, provider: "codex", label: "Codex · Second" } });
    const line = page.getByRole("region", { name: "Waiting change" });
    await expect(line).toContainText("Switches to Codex · Second when this reply is done", { timeout: 30_000 });

    // A message queued for the old agent before the switch, with an image only that agent's thread has.
    const queued = await page.evaluate(
      ([id, dataBase64]) =>
        window.zli?.runtime.dispatch({
          protocolVersion: 1,
          commandId: crypto.randomUUID(),
          command: {
            type: "thread.queue",
            threadId: id,
            queueId: crypto.randomUUID(),
            text: "Look at this",
            attachments: [{ name: "queued.png", mimeType: "image/png", dataBase64 }],
          },
        } as never),
      [threadId, PIXEL] as const,
    );
    expect(queued?.accepted).toBe(true);
    await expect(line).toContainText("when this reply and the queue are done");

    await ask({
      action: "hold",
      threadId,
      message: {
        text: "Then add tests",
        files: [{ name: "held.png", mimeType: "image/png", dataBase64: PIXEL }],
      },
    });
    await expect(line).toContainText("Then sends: Then add tests (1 file)");
    await page.reload();
    await expect(line).toContainText("Then sends: Then add tests (1 file)", { timeout: 30_000 });
    await page.screenshot({ path: test.info().outputPath("waiting.png") });

    // The mock holds again at the "[hold]" it reads in the conversation, so the second message stays queued.
    await line.getByRole("button", { name: "Switch now" }).click();
    const chat = () =>
      page.evaluate(async () => {
        const projection = await window.zli?.runtime.getProjection();
        const threads = (projection?.threads ?? []).map(({ threadId, status, continues }) => ({
          threadId,
          status,
          continues,
        }));
        const last = threads.at(-1)?.threadId;
        const sent = [...(projection?.messages ?? []), ...(projection?.queuedMessages ?? [])]
          .filter((message) => message.threadId === last && (!("role" in message) || message.role === "user"))
          .map(({ text, attachments }) => ({
            text,
            files: (attachments ?? []).map(({ name, path }) => ({ name, path })),
          }));
        return { threads, sent, left: (projection?.queuedMessages ?? []).filter((m) => m.threadId !== last).length };
      });
    await expect.poll(async () => (await chat()).sent.length, { timeout: 30_000 }).toBe(2);
    await expect(line).toHaveCount(0);
    const { threads, sent, left } = await chat();
    expect(threads).toHaveLength(2);
    expect(threads[0]).toMatchObject({ threadId, status: "stopped" });
    expect(threads[1]).toMatchObject({ continues: threadId });
    expect(left).toBe(0);
    expect(sent.map((message) => [message.text, message.files.map((file) => file.name)])).toEqual([
      ["Look at this", ["queued.png"]],
      ["Then add tests", ["held.png"]],
    ]);
    // Stored again for the new agent, which cannot read the old one's folder.
    for (const { files } of sent) expect(files[0]?.path).toContain(String(threads[1]?.threadId));
    await expect(page.locator(".chat-log")).toContainText("[hold] keep working");
    await page.screenshot({ path: test.info().outputPath("switched.png") });
  } finally {
    if (fixture) await closeDesktop(fixture);
  }
});
