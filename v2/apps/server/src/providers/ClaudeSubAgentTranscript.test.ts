import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ClaudeSubAgentTranscripts, parseSubAgentTranscript } from "./ClaudeSubAgentTranscript.js";

const threadId = "00000000-0000-4000-8000-000000000001";
const sessionId = "00000000-0000-4000-8000-0000000000aa";
const at = (second: number) => `2026-12-26T10:00:${String(second).padStart(2, "0")}.000Z`;

const task = (text: string, second = 0) => ({ type: "user", message: { content: text }, timestamp: at(second) });
const says = (second: number, ...content: unknown[]) => ({
  type: "assistant",
  message: { content },
  timestamp: at(second),
});
const text = (value: string) => ({ type: "text", text: value });
const call = (id: string, name: string, input: Record<string, unknown>) => ({ type: "tool_use", id, name, input });
const result = (second: number, id: string, content: unknown, isError = false) => ({
  type: "user",
  message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] },
  timestamp: at(second),
});
const lines = (...entries: unknown[]) => `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
const parse = (...entries: unknown[]) => parseSubAgentTranscript(lines(...entries), { threadId, cwd: "C:\\repo" });

const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});

describe("callOf", () => {
  it("finds the call that started a sub-agent, and nothing for an id that is not one", async () => {
    const home = await mkdtemp(join(tmpdir(), "zli-claude-home-"));
    folders.push(home);
    const folder = join(home, "projects", "C--repo", sessionId, "subagents");
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "agent-a7.meta.json"), JSON.stringify({ toolUseId: "toolu_7" }));
    const transcripts = new ClaudeSubAgentTranscripts();
    const source = { home, sessionId, cwd: "C:\\repo" };
    expect(await transcripts.callOf("a7", source)).toBe("toolu_7");
    expect(await transcripts.callOf("a8", source)).toBeUndefined();
    expect(await transcripts.callOf("../a7", source)).toBeUndefined();
  });
});

describe("parseSubAgentTranscript", () => {
  it("places each step after the text that came before it", () => {
    const { messages, activities, cut } = parse(
      task("Fix the poller"),
      { type: "attachment", attachment: { type: "todo_reminder" }, timestamp: at(0) },
      says(1, { type: "thinking", thinking: "Look at the file first." }, text("Reading.")),
      says(2, call("t1", "Read", { file_path: "C:\\repo\\src\\poll.ts" })),
      result(3, "t1", "1 line"),
      says(4, call("t2", "Bash", { command: "pnpm test", description: "Run the tests" })),
      result(5, "t2", [{ type: "text", text: "1 failed" }], true),
      says(6, text("**Done**")),
      says(7, call("t3", "Bash", { command: "sleep 9" })),
    );
    expect(cut).toBe(false);
    expect(messages.map(({ role, text: said }) => [role, said])).toEqual([
      ["user", "Fix the poller"],
      ["assistant", "Reading."],
      ["assistant", "**Done**"],
    ]);
    expect(activities).toMatchObject([
      { kind: "reasoning", text: "Look at the file first.", textOffset: 0 },
      { title: "Read src/poll.ts", files: ["src/poll.ts"], status: "completed", textOffset: 8, startedAt: at(2) },
      { title: "Run the tests", command: "pnpm test", status: "failed", detail: "1 failed", completedAt: at(5) },
      { status: "running", textOffset: 16 },
    ]);
    expect(new Set([...messages.slice(1), ...activities].map((entry) => entry.turnId))).toEqual(new Set(["sub-1"]));
  });

  it("shows messages passed on by the main agent, while it runs and after it finished", () => {
    const { messages } = parse(
      task("Start"),
      {
        type: "attachment",
        attachment: { type: "queued_command", prompt: "Check mobile too", origin: { kind: "coordinator" } },
        timestamp: at(1),
      },
      { type: "attachment", attachment: { type: "queued_command", prompt: "A task ended" }, timestamp: at(1) },
      says(2, text("Ok")),
      { type: "user", isMeta: true, message: { content: "Internal note" }, timestamp: at(3) },
      {
        type: "user",
        isMeta: true,
        origin: { kind: "coordinator" },
        message: {
          content:
            "The coordinator sent a message while you were working:\nOne\n\nmore\n\nAddress this before completing your current task.",
        },
        timestamp: at(4),
      },
      { ...says(5, text("API Error: overloaded")), isApiErrorMessage: true },
    );
    expect(messages.map(({ role, text: said }) => [role, said])).toEqual([
      ["user", "Start"],
      ["user", "Check mobile too"],
      ["assistant", "Ok"],
      ["user", "One\n\nmore"],
      ["system", "API Error: overloaded"],
    ]);
  });

  it("keeps the task and the newest entries of a very long run, with steps still in place", () => {
    const entries = Array.from({ length: 700 }, (_, i) => [
      says(1, text(`note ${i}`)),
      says(1, call(`c${i}`, "Bash", { command: `echo ${i}` })),
    ]).flat();
    const passedOn = {
      type: "attachment",
      attachment: { type: "queued_command", prompt: "Check mobile", origin: { kind: "coordinator" } },
      timestamp: at(1),
    };
    const { messages, activities, cut } = parse(task("The task"), passedOn, ...entries);
    expect(cut).toBe(true);
    expect(messages.slice(0, 2).map((message) => message.text)).toEqual(["The task", "Check mobile"]);
    expect(messages.length + activities.length).toBe(602);
    expect(activities.at(-1)?.title).toBe("echo 699");
    const length = messages.slice(2).reduce((sum, message) => sum + message.text.length, 0);
    expect(activities.at(-1)?.textOffset).toBe(length);
  });

  it("leaves out Claude's own mark of a stop, which nobody wrote", () => {
    const stop = (mark: string) => ({
      type: "user",
      message: { content: [{ type: "text", text: mark }] },
      timestamp: at(2),
    });
    const { messages } = parse(
      task("Start"),
      says(1, text("Reading.")),
      stop("[Request interrupted by user]"),
      stop("[Request interrupted by user for tool use]"),
      task("Why does it say [Request interrupted by user]?", 3),
    );
    expect(messages.map((message) => message.text)).toEqual([
      "Start",
      "Reading.",
      "Why does it say [Request interrupted by user]?",
    ]);
  });

  it("skips a half-written last line", () => {
    const written = `${lines(task("Go"))}{"type":"assistant","mess`;
    expect(parseSubAgentTranscript(written, { threadId }).messages).toHaveLength(1);
  });
});

describe("ClaudeSubAgentTranscripts", () => {
  async function home() {
    const folder = await mkdtemp(join(tmpdir(), "zli-subagent-"));
    folders.push(folder);
    const dir = join(folder, "projects", "C--repo", sessionId, "subagents");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "agent-other.meta.json"), JSON.stringify({ toolUseId: "toolu_other" }));
    await writeFile(join(dir, "agent-abc.meta.json"), JSON.stringify({ toolUseId: "toolu_1" }));
    await writeFile(join(dir, "agent-abc.jsonl"), lines(task("Go")));
    return { folder, file: join(dir, "agent-abc.jsonl") };
  }
  const ask = (toolUseId: string, known?: string) => ({ threadId, activityId: `${threadId}:${toolUseId}`, known });

  it("finds the sub-agent by the call that started it and answers only when it changed", async () => {
    const { folder, file } = await home();
    const reader = new ClaudeSubAgentTranscripts();
    const source = { home: folder, sessionId };
    const first = await reader.read(ask("toolu_1"), source);
    if (first.state !== "read") throw new Error("expected a transcript");
    expect(first).toMatchObject({ agentId: "abc", messages: [{ text: "Go" }] });
    expect(await reader.read(ask("toolu_1", first.revision), source)).toEqual({ state: "unchanged" });
    await appendFile(file, lines(says(1, text("Working"))));
    expect(await reader.read(ask("toolu_1", first.revision), source)).toMatchObject({
      state: "read",
      messages: [{ text: "Go" }, { text: "Working" }],
    });
    await rm(file);
    expect(await reader.read(ask("toolu_1"), source)).toEqual({ state: "none" });
  });

  it("answers none for an unknown call, another chat's step, and ids that are not plain", async () => {
    const { folder } = await home();
    const reader = new ClaudeSubAgentTranscripts();
    expect(await reader.read(ask("toolu_9"), { home: folder, sessionId })).toEqual({ state: "none" });
    expect(await reader.read(ask("toolu_1"), { home: folder, sessionId: `..\\${sessionId}` })).toEqual({
      state: "none",
    });
    expect(await reader.read({ threadId, activityId: "someone-else:toolu_1" }, { home: folder, sessionId })).toEqual({
      state: "none",
    });
  });
});
