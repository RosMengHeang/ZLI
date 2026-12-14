import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { closeDesktop, createGitFixture, launchDesktop, openNewAgentOptions } from "./desktop-fixtures.js";

for (const decision of ["Retry setup", "Continue anyway", "Restart runtime"]) {
  test(`queued chat waits for ${decision} during setup recovery`, async () => {
    const { repo, root } = await createGitFixture();
    const interrupted = decision === "Restart runtime";
    const setup = [
      "echo first >> steps.txt",
      interrupted
        ? "node -e \"const fs=require('fs');fs.appendFileSync('attempts.txt','x');if(!fs.existsSync('fixed.txt'))setTimeout(()=>process.exit(7),60000)\""
        : "node -e \"if (!require('fs').existsSync('fixed.txt')) process.exit(7)\"",
      "echo last >> steps.txt",
    ];
    await writeFile(join(repo, "zli.json"), JSON.stringify({ version: 1, worktree: { setup } }));
    const fixture = await launchDesktop(repo, root);
    const { page } = fixture;
    try {
      await openNewAgentOptions(page);
      const dialog = page.getByRole("dialog", { name: "New agent" });
      await dialog.getByText("Codex", { exact: true }).click();
      await dialog.getByText("Chat", { exact: true }).click();
      await dialog.getByText("New worktree", { exact: true }).click();
      await dialog.getByRole("button", { name: "Start agent" }).click();
      await page.getByRole("button", { name: "Run once", exact: true }).click();
      const state = () =>
        page.evaluate(async () => {
          const p = await window.zli?.runtime.getProjection();
          const record = p?.worktreeSetups?.[0];
          const w = p?.worktrees.find((entry) => entry.worktreeId === record?.worktreeId);
          return {
            setup: record?.status,
            status: w?.status,
            path: w?.path,
            chats: p?.threads.filter((t) => t.worktreeId === w?.worktreeId).length,
          };
        });
      if (interrupted) {
        await expect
          .poll(async () => {
            const { path } = await state();
            return path && readFile(join(path, "attempts.txt"), "utf8").catch(() => "");
          })
          .toBe("x");
        await page.evaluate(() => window.zli?.test?.restartRuntime());
      }
      await expect
        .poll(async () => (await state().catch(() => undefined))?.setup)
        .toBe(interrupted ? "interrupted" : "failed");
      const action = page
        .getByRole("button", { name: interrupted ? /Retry setup|Resume setup/ : decision, exact: true })
        .first();
      const failed = await state();
      expect(failed.status).not.toBe("ready");
      expect(failed.chats).toBe(0);
      await expect(action).toBeVisible();
      const path = failed.path;
      if (!path) throw new Error("No worktree");
      const steps = async () => (await readFile(join(path, "steps.txt"), "utf8")).trim().split(/\s+/);
      expect(await steps()).toEqual(["first"]);
      if (interrupted) expect(await readFile(join(path, "attempts.txt"), "utf8")).toBe("x");
      if (decision !== "Continue anyway") await writeFile(join(path, "fixed.txt"), "ok");
      await action.click();
      await page.getByRole("textbox", { name: "Message Codex" }).click();
      await expect.poll(state).toMatchObject({ status: "ready", chats: 1 });
      expect(await steps()).toEqual(decision !== "Continue anyway" ? ["first", "last"] : ["first"]);
      if (interrupted) expect(await readFile(join(path, "attempts.txt"), "utf8")).toBe("xx");
    } finally {
      await closeDesktop(fixture);
    }
  });
}
