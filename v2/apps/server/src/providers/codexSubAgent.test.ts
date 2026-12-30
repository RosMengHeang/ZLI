import { describe, expect, it } from "vitest";

import { codexSubAgentName, codexSubAgentTranscript } from "./codexSubAgent.js";

const options = { threadId: "00000000-0000-4000-8000-000000000001", agentId: "child", cwd: "C:\\repo" };
const start = Date.UTC(2026, 11, 26, 10);
const span = (from: number, to: number) => ({ startedAtMs: start + from * 1000, completedAtMs: start + to * 1000 });
const user = (text: string, at: number) => ({
  type: "userMessage",
  id: `u${at}`,
  content: [{ type: "text", text }],
  ...span(at, at),
});
const said = (text: string, at: number) => ({ type: "agentMessage", id: `a${at}`, text, ...span(at, at) });
const command = { type: "commandExecution", id: "c1", command: "pnpm test", status: "completed", exitCode: 0 };
const turn = (...items: unknown[]) => ({ id: "t", startedAt: start / 1000, items, error: null });

describe("codexSubAgentTranscript", () => {
  it("reads its turns as a chat's, with each step after the text before it", () => {
    const turns = [
      turn(user("Fix it", 0), said("Looking.", 1), { ...command, ...span(2, 5) }, said("Fixed.", 6)),
      turn(user("And mobile", 9), { ...command, id: "c2", status: "inProgress", startedAtMs: start + 10_000 }),
    ];
    const read = codexSubAgentTranscript(turns, options);
    if (read.state !== "read") throw new Error(read.state);
    expect(read).toMatchObject({ agentId: "child", cut: false });
    expect(read.messagesHidden).toBeUndefined();
    expect(read.messages.map(({ role, text }) => [role, text])).toEqual([
      ["user", "Fix it"],
      ["assistant", "Looking."],
      ["assistant", "Fixed."],
      ["user", "And mobile"],
    ]);
    expect(read.activities).toMatchObject([
      { kind: "command", status: "completed", textOffset: 8, startedAt: "2026-12-26T10:00:02.000Z" },
      { kind: "command", status: "running", textOffset: 0 },
    ]);
    expect(read.activities[0]?.turnId).toBe(read.messages[1]?.turnId);
    expect(read.activities[1]?.turnId).not.toBe(read.activities[0]?.turnId);
    expect(codexSubAgentTranscript(turns, { ...options, known: read.revision })).toEqual({ state: "unchanged" });
  });

  it("says when Codex left out what was written to it, and shows why a turn failed", () => {
    const read = codexSubAgentTranscript([{ ...turn(said("Hm.", 1)), error: { message: "Out of credits" } }], options);
    expect(read).toMatchObject({ messagesHidden: true, messages: [{ text: "Hm." }, { role: "system" }] });
    expect(codexSubAgentTranscript([], options)).toEqual({ state: "none" });
  });
});

describe("codexSubAgentName", () => {
  it("uses the task's name, then the start of the prompt", () => {
    expect(codexSubAgentName({ path: "/root/fix_release_poller", prompt: "Long prompt" })).toBe("Fix release poller");
    expect(codexSubAgentName({ prompt: "\n  Fix the poller.\nThen test it." })).toBe("Fix the poller.");
    expect(codexSubAgentName({ prompt: "word ".repeat(40) }).length).toBeLessThanOrEqual(80);
    expect(codexSubAgentName({})).toBe("Sub-agent");
  });
});
