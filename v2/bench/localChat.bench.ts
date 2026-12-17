import { expect, test } from "@playwright/test";
import {
  closeDesktop,
  createGitFixture,
  launchDesktop,
  openNewAgentOptions,
  sendChatMessage,
} from "../tests/e2e/desktop-fixtures.js";

test("local chat command receipts and runtime reconnect", async () => {
  test.skip(process.env.ZLI_BENCH_LOCAL !== "1", "Run with ZLI_BENCH_LOCAL=1.");
  const { repo, root } = await createGitFixture();
  const fixture = await launchDesktop(repo, root);
  try {
    const { page } = fixture;
    await openNewAgentOptions(page);
    const dialog = page.getByRole("dialog", { name: "New agent" });
    await dialog.getByText("Codex", { exact: true }).click();
    await dialog.getByText("Chat", { exact: true }).click();
    await dialog.getByRole("button", { name: "Start agent" }).click();
    await sendChatMessage(page, "[hold] measure receipt");
    await expect(page.getByRole("button", { name: "Stop Codex" })).toBeVisible();
    const { times, threadId } = await page.evaluate(async () => {
      const runtime = window.zli?.runtime;
      const threadId = (await runtime?.getProjection())?.threads[0]?.threadId;
      if (!runtime || !threadId) throw new Error("Missing runtime thread");
      const times: number[] = [];
      for (let index = 0; index < 30; index++) {
        const queueId = crypto.randomUUID();
        const start = performance.now();
        const response = await runtime.dispatch({
          protocolVersion: 1,
          commandId: crypto.randomUUID(),
          command: { type: "thread.queue", threadId, queueId, text: `sample ${index}` },
        });
        if (!response?.accepted) throw new Error(`Queue rejected sample ${index}`);
        times.push(performance.now() - start);
        const removed = await runtime.dispatch({
          protocolVersion: 1,
          commandId: crypto.randomUUID(),
          command: { type: "thread.queue.remove", threadId, queueId },
        });
        if (!removed?.accepted) throw new Error(`Could not remove sample ${index}`);
      }
      return { times, threadId };
    });
    const start = performance.now();
    await page.evaluate(() => {
      if (!window.zli?.test) throw new Error("Missing restart hook");
      return window.zli.test.restartRuntime();
    });
    await expect
      .poll(
        () =>
          page
            .evaluate(async (id) => {
              const reply = await window.zli?.runtime.dispatch({
                protocolVersion: 1,
                commandId: crypto.randomUUID(),
                command: { type: "thread.history", threadIds: [id], window: true, limit: 1 },
              });
              return reply?.accepted;
            }, threadId)
            .catch(() => false),
        { intervals: [50], timeout: 30000 },
      )
      .toBe(true);
    const reconnectMs = performance.now() - start;
    const p95 = [...times].sort((a, b) => a - b)[Math.ceil(times.length * 0.95) - 1];
    console.log({ firstMs: times[0], p95, worstMs: Math.max(...times), reconnectMs });
    expect(p95).toBeLessThan(100);
    expect(reconnectMs).toBeLessThan(5000);
  } finally {
    await closeDesktop(fixture);
  }
});
