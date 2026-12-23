import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { copySession, findSession, placeSession } from "./agentSessions.js";

const OLD = "11111111-1111-4111-8111-111111111111";
const NEW = "22222222-2222-4222-8222-222222222222";
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "zli-sessions-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

async function written(records: object[]): Promise<{ path: string; start: number; bytes: number }> {
  const path = join(dir, "from.jsonl");
  await writeFile(path, records.map((record) => JSON.stringify(record)).join("\n"));
  return { path, start: 0, bytes: (await stat(path)).size };
}
const read = async (path: string) =>
  (await readFile(path, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);

describe("agent sessions", () => {
  it("keeps a Claude Code conversation joined up when records between are left out", async () => {
    const from = await written([
      { type: "user", uuid: "a", parentUuid: null, message: "one", sessionId: OLD, cwd: "/old", organizationId: "o" },
      { type: "progress", uuid: "b", parentUuid: "a", sessionId: OLD },
      { type: "progress", uuid: "c", parentUuid: "b", sessionId: OLD },
      { type: "api-request", message: "whole request", sessionId: OLD },
      { type: "assistant", uuid: "d", parentUuid: "c", message: "two", sessionId: OLD, cwd: "/old" },
    ]);
    const to = join(dir, "to.jsonl");
    expect(await copySession("claude-code", from, to, { id: NEW, cwd: "/new" })).toBe(true);
    expect(await read(to)).toEqual([
      { type: "user", uuid: "a", parentUuid: null, message: "one", sessionId: NEW, cwd: "/new" },
      { type: "assistant", uuid: "d", parentUuid: "a", message: "two", sessionId: NEW, cwd: "/new" },
    ]);
  });

  it("places a Codex session without the policies it ran under, and finds it again", async () => {
    const meta = { id: OLD, session_id: OLD, cwd: "/old", history_mode: "legacy", runtime_workspace_roots: ["/old"] };
    const from = await written([
      { type: "session_meta", payload: { ...meta, forked_from_id: "p", git: { branch: "x" }, account_scoped: true } },
      { type: "session_meta", payload: { id: "p", cwd: "/older" } },
      { type: "turn_context", payload: { cwd: "/old", sandbox_policy: { type: "danger-full-access" } } },
      { type: "event_msg", payload: { type: "thread_settings_applied", approval_policy: "never" } },
      { type: "response_item", payload: { type: "message", role: "user" } },
    ]);
    expect(await placeSession("codex", dir, from, { id: NEW, cwd: "/new" })).toBe(true);
    const path = await findSession("codex", dir, NEW);
    const [first, second, third, ...more] = await read(path ?? "");
    expect(first?.payload).toEqual({
      id: NEW,
      session_id: NEW,
      cwd: "/new",
      history_mode: "legacy",
      forked_from_id: "p",
    });
    expect(second?.payload).toMatchObject({ id: "p" });
    expect(third?.type).toBe("response_item");
    expect(more).toEqual([]);
  });

  it("leaves nothing behind for a session it cannot carry", async () => {
    const to = join(dir, "out", "to.jsonl");
    expect(await copySession("claude-code", await written([{ type: "summary", summary: "x" }]), to)).toBe(false);
    const split = [
      { type: "session_meta", payload: { id: OLD, history_mode: "paginated" } },
      { type: "response_item", payload: { type: "message" } },
    ];
    expect(await copySession("codex", await written(split), to)).toBe(false);
    expect(await readdir(join(dir, "out"))).toEqual([]);
  });

  it("looks up session ids only, never paths", async () => {
    await mkdir(join(dir, "projects", "p"), { recursive: true });
    await writeFile(join(dir, "projects", "secret.jsonl"), "{}");
    expect(await findSession("claude-code", dir, "../secret")).toBeUndefined();
    await expect(
      placeSession("claude-code", dir, await written([{ type: "user" }]), { id: "../../x", cwd: "/n" }),
    ).rejects.toThrow("Not a session id");
  });
});
