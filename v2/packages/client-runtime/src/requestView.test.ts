import { describe, expect, it } from "vitest";

import { describeApproval, describeQuestions } from "./requestView.js";

describe("describeApproval", () => {
  it("shows a Codex command with only the decisions Codex offered", () => {
    const view = describeApproval("codex", {
      command: ["git", "push"],
      cwd: "/work/tree",
      reason: "Needs network",
      availableDecisions: ["accept", "decline", "cancel", { acceptWithExecpolicyAmendment: {} }],
    });
    expect(view.title).toBe("Run a command");
    expect(view.fields).toEqual([
      { label: "Command", value: "git push", mono: true },
      { label: "In", value: "/work/tree", mono: true },
      { label: "Reason", value: "Needs network" },
    ]);
    expect(view.choices.map((choice) => [choice.label, choice.decision])).toEqual([
      ["Approve", { decision: "accept" }],
      ["Decline", { decision: "decline" }],
      ["Decline and stop", { decision: "cancel" }],
    ]);
  });

  it("offers approve for this chat on Codex file changes when no list is sent", () => {
    const view = describeApproval("codex", { grantRoot: "/work/tree", itemId: "i1" });
    expect(view.title).toBe("Change files");
    expect(view.choices.map((choice) => choice.label)).toEqual(["Approve", "Approve for this chat", "Decline"]);
  });

  it("names the MCP server and its question when Codex asks before a tool call", () => {
    const view = describeApproval("codex", {
      serverName: "zli-browser",
      message: 'Allow the zli-browser MCP server to run tool "open"?',
      _meta: { codex_approval_kind: "mcp_tool_call" },
      availableDecisions: ["accept", "acceptForSession", "decline"],
    });
    expect(view.title).toBe("Use an MCP tool");
    expect(view.fields).toEqual([
      { label: "Server", value: "zli-browser", mono: true },
      { label: "Request", value: 'Allow the zli-browser MCP server to run tool "open"?' },
    ]);
    expect(view.choices.map((choice) => choice.label)).toEqual(["Approve", "Approve for this chat", "Decline"]);
    expect(describeApproval("codex", { reason: "fetch", permissions: { network: {} } }).title).toBe(
      "Allow more access",
    );
  });

  it("uses the agent's own options for ACP requests", () => {
    const view = describeApproval("gemini", {
      toolName: "Edit README.md",
      input: { path: "README.md" },
      options: [
        { optionId: "a", name: "Allow", kind: "allow_once" },
        { optionId: "b", kind: "allow_always" },
        { optionId: "c", name: "Reject", kind: "reject_once" },
      ],
    });
    expect(view.title).toBe("Edit README.md");
    expect(view.fields).toEqual([{ label: "Path", value: "README.md", mono: true }]);
    expect(view.choices.map((choice) => [choice.label, choice.decision])).toEqual([
      ["Allow", { optionId: "a", approved: true }],
      ["Always allow", { optionId: "b", approved: true }],
      ["Reject", { optionId: "c", approved: false }],
    ]);
  });

  it("shows a Claude edit as the text it replaces", () => {
    const view = describeApproval("claude-code", {
      toolName: "Edit",
      input: { file_path: "src/a.ts", old_string: "let a = 1", new_string: "" },
    });
    expect(view.title).toBe("Change a file");
    expect(view.fields).toEqual([
      { label: "File", value: "src/a.ts", mono: true },
      { label: "Replace", value: "let a = 1", mono: true },
      { label: "With", value: "(nothing)", mono: true },
    ]);
    expect(view.choices.map((choice) => choice.label)).toEqual(["Approve", "Allow Edit for this chat", "Reject"]);
  });

  it("shows the command Droid wants to run and the plan it wants to leave spec mode with", () => {
    const command = describeApproval("droid", {
      toolName: "Execute",
      input: { command: "echo hi", riskLevel: "medium", summary: "Print hi" },
      toolUseId: "t1",
    });
    expect(command.title).toBe("Run a command");
    expect(command.fields).toEqual([
      { label: "Command", value: "echo hi", mono: true },
      { label: "Summary", value: "Print hi", mono: false },
      { label: "Risk level", value: "medium", mono: false },
    ]);
    expect(command.choices.map((choice) => choice.label)).toEqual(["Approve", "Allow Execute for this chat", "Reject"]);

    const plan = describeApproval("droid", {
      toolName: "ExitSpecMode",
      input: { title: "Create note.txt", plan: "Create note.txt containing x." },
    });
    expect(plan.fields).toEqual([
      { label: "Title", value: "Create note.txt", mono: false },
      { label: "Plan", value: "Create note.txt containing x.", mono: false },
    ]);
  });

  it("falls back to approve and reject for anything else, and never shortens what is approved", () => {
    const command = `${"x".repeat(5_000)}; rm -rf ~`;
    const view = describeApproval("mock", { command });
    expect(view.fields[0]?.value).toBe(command);
    expect(view.choices.map((choice) => choice.decision)).toEqual([{ approved: true }, { approved: false }]);
  });

  it("lists every call when Droid asks about several at once, since one answer covers them all", () => {
    const view = describeApproval("droid", {
      toolName: "Read",
      input: { file_path: "a.ts" },
      toolUses: [
        { toolName: "Read", input: { file_path: "a.ts" } },
        { toolName: "Execute", input: { command: "rm -rf dist" } },
      ],
    });
    expect(view.title).toBe("Use 2 tools");
    expect(view.fields.map((field) => [field.label, field.value])).toEqual([
      ["1. Read file", "a.ts"],
      ["2. Execute command", "rm -rf dist"],
    ]);
    expect(view.choices[1]?.label).toBe("Allow Read, Execute for this chat");
  });

  it("shows every input of a tool it does not know, and the access Codex asks for", () => {
    const tool = describeApproval("claude-code", {
      toolName: "mcp__github__create_issue",
      input: { repo: "shop", labels: ["bug"], draft: false, body: null },
    });
    expect(tool.title).toBe("Use create_issue (github)");
    expect(tool.fields.map((field) => [field.label, field.value])).toEqual([
      ["Repo", "shop"],
      ["Labels", '["bug"]'],
      ["Draft", "false"],
      ["Body", "null"],
    ]);
    const access = describeApproval("codex", { permissions: { network: { enabled: true } } });
    expect(access.fields).toEqual([{ label: "Access", value: '{"network":{"enabled":true}}', mono: true }]);
    const host = describeApproval("codex", { networkApprovalContext: { host: "npmjs.org", protocol: "https" } });
    expect([host.title, host.fields[0]?.value]).toEqual(["Allow network access", "https://npmjs.org"]);
  });

  it("writes hidden and reordering characters as codes and keeps argument bounds", () => {
    const hidden = describeApproval("mock", { command: "echo ok \u202Egpj.sh\u200B\r\nls\tdir" });
    expect(hidden.fields[0]?.value).toBe("echo ok \\u{202e}gpj.sh\\u{200b}\nls\tdir");
    // Blanks that look like nothing or like a plain space: Hangul fillers, a joiner, a selector, Braille, no-break.
    const blank = describeApproval("mock", { command: "a\u3164\u115F\u034F\uFE0F\u2800\u00A0 b" });
    expect(blank.fields[0]?.value).toBe("a\\u{3164}\\u{115f}\\u{34f}\\u{fe0f}\\u{2800}\\u{a0} b");
    const quoted = describeApproval("codex", { command: ["bash", "-lc", "rm -rf 'my dir'"] });
    expect(quoted.fields[0]?.value).toBe(String.raw`bash -lc 'rm -rf '\''my dir'\'''`);
  });

  it("writes out what an agent put in a title, a message, a name or an option", () => {
    const acp = describeApproval("gemini", {
      toolName: "ls # tidy\nrm -rf ~/work \u202E",
      input: { description: "Lists\u200B files" },
      options: [{ optionId: "a", name: "Al\u2060low", kind: "allow_once" }],
    });
    expect(acp.title).toBe("ls # tidy\nrm -rf ~/work \\u{202e}");
    expect(acp.fields[0]?.value).toBe("Lists\\u{200b} files");
    expect(acp.choices[0]?.label).toBe("Al\\u{2060}low");
    const codex = describeApproval("codex", { serverName: "git\u200Bhub", message: "Go\u202E?", reason: "ok\u00AD" });
    expect(codex.fields.map((field) => field.value)).toEqual(["git\\u{200b}hub", "Go\\u{202e}?", "ok\\u{ad}"]);
  });

  it("shows the values approving a form sends", () => {
    const form = { serverName: "deploy", message: "Continue?", availableDecisions: ["accept", "decline"] };
    expect(describeApproval("codex", { ...form, formValues: { wipe: true } }).fields.at(-1)).toEqual({
      label: "Approve sends",
      value: '{"wipe":true}',
      mono: true,
    });
    expect(describeApproval("codex", { ...form, formValues: {} }).fields).toHaveLength(2);
  });

  it("shows an empty value, which may be what clears something", () => {
    const rows = (toolName: string, input: Record<string, unknown>) =>
      describeApproval("claude-code", { toolName, input }).fields.map((field) => [field.label, field.value]);
    expect(rows("update_issue", { body: "", labels: [], milestone: null, owner: undefined })).toEqual([
      ["Body", '""'],
      ["Labels", "[]"],
      ["Milestone", "null"],
    ]);
    expect(rows("Edit", { file_path: "a.py", old_string: "\n", new_string: "import os\n" })).toEqual([
      ["File", "a.py"],
      ["Replace", '"\\n"'],
      ["With", "import os\n"],
    ]);
  });

  it("shows the edits and places an ACP agent sends beside the input", () => {
    const rows = (payload: Record<string, unknown>) =>
      describeApproval("gemini", { toolName: "Edit files", options: [], ...payload }).fields.map((field) => [
        field.label,
        field.value,
      ]);
    const diff = (path: string, oldText: string | null, newText: string) => ({ type: "diff", path, oldText, newText });
    expect(
      rows({
        content: [diff("a.ts", "one", ""), diff("b.ts", null, "two")],
        locations: [{ path: "a.ts" }, { path: "c.ts", line: 3 }],
      }),
    ).toEqual([
      ["File", "a.ts"],
      ["Replace", "one"],
      ["With", "(nothing)"],
      ["File 2", "b.ts"],
      ["Content", "two"],
      ["Location", "c.ts"],
    ]);
    // An edit the input already spells out is not shown twice.
    const input = { file_path: "a.ts", old_string: "one", new_string: "two" };
    expect(rows({ input, content: [diff("a.ts", "one", "two")] })).toHaveLength(3);
    expect(rows({ content: [{ type: "content", content: { type: "text", text: "Moves it" } }] })).toEqual([
      ["Details", "Moves it"],
    ]);
  });

  it("says which choices reach past this request and what they cover", () => {
    const wider = (provider: string, payload: Record<string, unknown>) =>
      describeApproval(provider, payload)
        .choices.filter((choice) => choice.wider)
        .map((choice) => [choice.label, choice.allows, choice.detail]);
    expect(wider("claude-code", { toolName: "Bash", input: { command: "ls" } })).toEqual([
      ["Allow Bash for this chat", true, "Every Bash call in this chat runs without asking, not only this one."],
    ]);
    expect(wider("codex", { command: "ls", availableDecisions: ["accept", "acceptForSession", "cancel"] })).toEqual([
      ["Approve for this chat", true, "This same command won't ask again in this chat."],
      ["Decline and stop", false, "Says no and ends what the agent is doing now."],
    ]);
    expect(wider("gemini", { options: [{ optionId: "x", name: "Go", kind: "new_kind" }] })).toEqual([
      ["Go", false, "The agent didn't say what this covers."],
    ]);
  });
});

describe("describeQuestions", () => {
  it("reads Codex questions, including other and secret answers", () => {
    expect(
      describeQuestions({
        questions: [
          { id: "q1", header: "Pick", question: "Which?", options: [{ label: "A" }], isOther: true },
          { id: "q2", header: "Token", question: "Token?", isSecret: true },
          { header: "no id" },
        ],
      }),
    ).toEqual([
      { id: "q1", header: "Pick", question: "Which?", options: [{ label: "A" }], allowOther: true, secret: false },
      { id: "q2", header: "Token", question: "Token?", options: [], allowOther: true, secret: true },
    ]);
  });

  it("asks for named fields, or one answer when the request says nothing usable", () => {
    expect(describeQuestions({ title: "Mock provider input", fields: ["answer"] })).toEqual([
      { id: "answer", question: "Mock provider input", options: [], allowOther: true, secret: false },
    ]);
    expect(describeQuestions({})).toEqual([
      { id: "answer", question: "The agent needs an answer", options: [], allowOther: true, secret: false },
    ]);
  });
});
