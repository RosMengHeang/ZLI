/** Turns a provider's raw approval or input request into what the person needs to decide. */

export type RequestField = { label: string; value: string; mono?: boolean };

export type RequestChoice = {
  key: string;
  label: string;
  decision: unknown;
  tone: "primary" | "secondary" | "danger";
  /** Lets the agent go ahead, as opposed to refusing it. */
  allows: boolean;
  /** Reaches past this one request: keeps allowing, keeps refusing, or also stops the turn. */
  wider: boolean;
  /** What a wider choice covers, in one line. */
  detail?: string;
};

export type ApprovalView = { title: string; fields: RequestField[]; choices: RequestChoice[] };

export type InputQuestion = {
  id: string;
  header?: string;
  question: string;
  options: { label: string; description?: string | undefined }[];
  /** A free-text answer is allowed next to, or instead of, the options. */
  allowOther: boolean;
  secret: boolean;
};

const CODEX_DECISIONS: Record<string, Omit<RequestChoice, "key" | "decision">> = {
  accept: { label: "Approve", tone: "primary", allows: true, wider: false },
  acceptForSession: { label: "Approve for this chat", tone: "secondary", allows: true, wider: true },
  decline: { label: "Decline", tone: "secondary", allows: false, wider: false },
  cancel: {
    label: "Decline and stop",
    tone: "danger",
    allows: false,
    wider: true,
    detail: "Says no and ends what the agent is doing now.",
  },
};

export function describeApproval(provider: string, payload: Record<string, unknown>): ApprovalView {
  if (payload.kind === "app-action") return appActionApproval(payload);
  if (provider === "codex") return codexApproval(payload);
  if (Array.isArray(payload.options)) return acpApproval(payload);
  if (typeof payload.toolName === "string") {
    return toolApproval(payload.toolName, record(payload.input) ?? {}, toolCalls(payload.toolUses));
  }
  const command = text(payload.command);
  return {
    title: prose(payload.title) ?? (command ? "Run a command" : "Approve this action"),
    fields: command ? [{ label: "Command", value: exact(command), mono: true }] : [],
    choices: approveReject(),
  };
}

function codexApproval(payload: Record<string, unknown>): ApprovalView {
  const command = commandText(payload.command);
  const server = prose(payload.serverName);
  const fields: RequestField[] = [];
  if (server) fields.push({ label: "Server", value: server, mono: true });
  const message = prose(payload.message);
  if (message) fields.push({ label: "Request", value: message });
  if (command) fields.push({ label: "Command", value: exact(command), mono: true });
  const cwd = text(payload.cwd);
  if (cwd) fields.push({ label: "In", value: exact(cwd), mono: true });
  const host = networkHost(payload);
  if (host) fields.push({ label: "Network", value: exact(host), mono: true });
  const root = text(payload.grantRoot);
  if (root) fields.push({ label: "Write access to", value: exact(root), mono: true });
  // What an MCP tool is called with, and the access a request asks for, are part of what is being approved.
  addField(fields, "Input", record(payload._meta)?.tool_params ?? undefined);
  addField(fields, "Access", payload.permissions ?? undefined);
  addField(fields, "Extra access", payload.additionalPermissions ?? undefined);
  // Approving an MCP server's form answers it with these values; the person has not typed any.
  const formValues = record(payload.formValues) ?? {};
  if (Object.keys(formValues).length > 0) addField(fields, "Approve sends", formValues);
  const reason = prose(payload.reason);
  if (reason) fields.push({ label: "Reason", value: reason });
  const offered = Array.isArray(payload.availableDecisions)
    ? payload.availableDecisions.filter(
        (value): value is string => typeof value === "string" && value in CODEX_DECISIONS,
      )
    : ["accept", "acceptForSession", "decline"];
  const title = codexTitle(payload, command, server);
  const choices = (offered.length > 0 ? offered : ["accept", "decline"]).flatMap((decision): RequestChoice[] => {
    const known = CODEX_DECISIONS[decision];
    if (!known) return [];
    const detail = decision === "acceptForSession" ? codexSessionScope(title) : known.detail;
    return [{ key: decision, ...known, ...(detail ? { detail } : {}), decision: { decision } }];
  });
  return { title, fields, choices };
}

/** What Codex remembers for the rest of the session, by the kind of request. */
function codexSessionScope(title: string): string {
  if (title === "Change files") return "More changes to these same files won't ask again in this chat.";
  if (title === "Run a command") return "This same command won't ask again in this chat.";
  if (title === "Use an MCP tool") return "This same tool won't ask again in this chat.";
  return "Keeps this access for the rest of this chat.";
}

function networkHost(payload: Record<string, unknown>): string | undefined {
  const network = record(payload.networkApprovalContext);
  const host = text(network?.host);
  const protocol = text(network?.protocol);
  return host && protocol ? `${protocol}://${host}` : host;
}

function codexTitle(payload: Record<string, unknown>, command: string | undefined, server: string | undefined): string {
  if (server)
    return record(payload._meta)?.codex_approval_kind === "mcp_tool_call" ? "Use an MCP tool" : "Answer an MCP server";
  if (record(payload.permissions)) return "Allow more access";
  if (!command && networkHost(payload)) return "Allow network access";
  return command ? "Run a command" : "Change files";
}

function acpApproval(payload: Record<string, unknown>): ApprovalView {
  const title = prose(payload.toolName) ?? "Use a tool";
  const fields = inputFields(record(payload.input) ?? {});
  addContent(fields, payload.content);
  for (const location of Array.isArray(payload.locations) ? payload.locations : []) {
    const path = text(record(location)?.path);
    if (path && !fields.some((field) => field.value === exact(path))) addField(fields, "Location", path);
  }
  const options = (payload.options as unknown[]).map(record).filter((option) => text(option?.optionId));
  const choices: RequestChoice[] = options.map((option) => {
    const optionId = text(option?.optionId) ?? "";
    const kind = text(option?.kind) ?? "";
    const allow = kind.startsWith("allow");
    return {
      key: optionId,
      label: prose(option?.name) ?? ACP_KIND_LABELS[kind] ?? exact(optionId),
      tone: kind === "allow_once" ? "primary" : "secondary",
      allows: allow,
      wider: kind !== "allow_once" && kind !== "reject_once",
      ...(kind === "allow_once" || kind === "reject_once"
        ? {}
        : { detail: ACP_WIDER_DETAILS[kind] ?? "The agent didn't say what this covers." }),
      decision: { optionId, approved: allow },
    };
  });
  return { title, fields, choices: choices.length > 0 ? choices : approveReject() };
}

/** What an ACP agent says its call does: file edits as text replaced and text written, and any notes. */
function addContent(fields: RequestField[], content: unknown): void {
  if (!Array.isArray(content)) return;
  const input = [...fields];
  const inInput = (label: string, value: string) =>
    input.some((field) => field.label === label && field.value === value);
  const diffs = content.filter((entry) => record(entry)?.type === "diff");
  for (const entry of content) {
    const item = record(entry);
    const block = record(item?.content);
    if (item?.type === "diff" && typeof item.newText === "string") {
      const path = text(item.path);
      // The input often names the same single file and holds the same edit.
      if (path && !(diffs.length === 1 && input.some((field) => field.value === exact(path))))
        addField(fields, "File", path);
      const before = typeof item.oldText === "string" ? visible(item.oldText, "(nothing)") : undefined;
      const after = visible(item.newText, before === undefined ? "(empty file)" : "(nothing)");
      if (before === undefined) {
        if (!inInput("Content", after)) push(fields, "Content", after);
      } else if (!(inInput("Replace", before) && inInput("With", after))) {
        push(fields, "Replace", before);
        push(fields, "With", after);
      }
    } else if (block?.type === "text" && typeof block.text === "string") {
      addField(fields, "Details", block.text);
    } else {
      // An image or a sound is named by its size, since its bytes say nothing to a reader.
      const data = typeof block?.data === "string" ? { data: `${block.data.length} characters` } : undefined;
      addField(fields, "Details", data ? { ...block, ...data } : entry);
    }
  }
}

const ACP_KIND_LABELS: Record<string, string> = {
  allow_once: "Allow once",
  allow_always: "Always allow",
  reject_once: "Reject",
  reject_always: "Always reject",
};

// The agent names these options and keeps the rule itself, so the card says only what every agent does with them.
const ACP_WIDER_DETAILS: Record<string, string> = {
  allow_always: "Lasts past this request. The agent decides what else it covers.",
  reject_always: "Refuses later requests like this one without asking.",
};

function toolApproval(
  toolName: string,
  input: Record<string, unknown>,
  others: { toolName: string; input: Record<string, unknown> }[],
): ApprovalView {
  const command = text(input.command);
  const file = text(input.file_path) ?? text(input.notebook_path) ?? text(input.path);
  const names = [
    ...new Set((others.length > 1 ? others.map((tool) => tool.toolName) : [toolName]).map(toolLabel)),
  ].join(", ");
  const title =
    others.length > 1
      ? `Use ${others.length} tools`
      : command
        ? "Run a command"
        : file && /write|edit/iu.test(toolName)
          ? "Change a file"
          : `Use ${toolLabel(toolName)}`;
  return {
    title,
    // One answer covers every call in the request, so each one is listed.
    fields:
      others.length > 1
        ? others.flatMap((tool, index) => {
            const fields = inputFields(tool.input);
            const name = `${index + 1}. ${toolLabel(tool.toolName)}`;
            return fields.length > 0
              ? fields.map((field) => ({ ...field, label: `${name} ${field.label.toLowerCase()}` }))
              : [{ label: name, value: "No details given" }];
          })
        : inputFields(input),
    choices: [
      { key: "approve", label: "Approve", tone: "primary", allows: true, wider: false, decision: { approved: true } },
      {
        key: "session",
        label: `Allow ${names} for this chat`,
        tone: "secondary",
        allows: true,
        wider: true,
        detail: `Every ${names} call in this chat runs without asking, not only this one.`,
        decision: { approved: true, scope: "session" },
      },
      { key: "reject", label: "Reject", tone: "secondary", allows: false, wider: false, decision: { approved: false } },
    ],
  };
}

/** "mcp__github__create_issue" reads "create_issue (github)": the tool, then the server it comes from. */
function toolLabel(toolName: string): string {
  const mcp = /^mcp__(.+?)__(.+)$/u.exec(toolName);
  return exact(mcp ? `${mcp[2]} (${mcp[1]})` : toolName);
}

/** Droid can ask about several tool calls at once. */
function toolCalls(value: unknown): { toolName: string; input: Record<string, unknown> }[] {
  if (!Array.isArray(value)) return [];
  return value.map((entry) => {
    const tool = record(entry);
    return { toolName: text(tool?.toolName) ?? "Tool", input: record(tool?.input) ?? {} };
  });
}

const INPUT_FIELDS: readonly { key: string; label: string; mono: boolean }[] = [
  { key: "command", label: "Command", mono: true },
  { key: "file_path", label: "File", mono: true },
  { key: "notebook_path", label: "Notebook", mono: true },
  { key: "path", label: "Path", mono: true },
  { key: "url", label: "URL", mono: true },
  { key: "pattern", label: "Pattern", mono: true },
  { key: "query", label: "Query", mono: false },
  { key: "description", label: "Description", mono: false },
  { key: "title", label: "Title", mono: false },
  { key: "plan", label: "Plan", mono: false },
  { key: "summary", label: "Summary", mono: false },
  { key: "riskLevel", label: "Risk level", mono: false },
];

/** Everything the tool is called with: the inputs with a plain name first, then the rest under their own names. */
function inputFields(input: Record<string, unknown>): RequestField[] {
  const fields: RequestField[] = [];
  const shown = new Set<string>();
  for (const { key, label, mono } of INPUT_FIELDS) {
    const value = key === "command" ? commandText(input[key]) : text(input[key]);
    if (!value) continue;
    shown.add(key);
    push(fields, label, exact(value), mono);
  }
  if (typeof input.old_string === "string" && typeof input.new_string === "string") {
    shown.add("old_string").add("new_string");
    push(fields, "Replace", visible(input.old_string, "(nothing)"));
    push(fields, "With", visible(input.new_string, "(nothing)"));
  }
  if (typeof input.content === "string") {
    shown.add("content");
    push(fields, "Content", visible(input.content, "(empty file)"));
  }
  for (const [key, value] of Object.entries(input)) if (!shown.has(key)) addField(fields, inputLabel(key), value);
  return fields;
}

/** "run_in_background" and "runInBackground" both read "Run in background". */
function inputLabel(key: string): string {
  const words = key
    .replace(/([a-z\d])([A-Z])/gu, "$1 $2")
    .replace(/[_-]+/gu, " ")
    .trim()
    .toLowerCase();
  return exact(words ? words.charAt(0).toUpperCase() + words.slice(1) : key);
}

/** Adds any value in full, structures as JSON. An empty one shows too: clearing a field can be the whole point. */
function addField(fields: RequestField[], label: string, value: unknown): void {
  if (value === undefined) return;
  const line = JSON.stringify(value);
  push(
    fields,
    label,
    visible(typeof value === "string" ? value : line.length <= 60 ? line : JSON.stringify(value, null, 2)),
  );
}

/** Labels tell the rows apart, so a repeated one is numbered. */
function push(fields: RequestField[], label: string, value: string, mono = true): void {
  let unique = label;
  for (let count = 2; fields.some((field) => field.label === unique); count += 1) unique = `${label} ${count}`;
  fields.push({ label: unique, value, mono });
}

/** Text as it is, except that nothing and bare whitespace are written out. */
function visible(value: string, empty = '""'): string {
  if (value === "") return empty;
  return exact(value.trim() ? value : JSON.stringify(value));
}

/**
 * A buddy wants to act in one of the person's connected apps (send, post, change, delete, or run code there).
 * ZLI's own relay asks, whatever the agent, so the card reads the same for every buddy: what, where, and the details.
 */
function appActionApproval(payload: Record<string, unknown>): ApprovalView {
  const fields: RequestField[] = [];
  const apps = prose(payload.apps);
  if (apps) fields.push({ label: "In", value: apps });
  const actions = text(payload.actions);
  if (actions) fields.push({ label: "Action", value: exact(actions), mono: true });
  const details = text(payload.details);
  if (details) fields.push({ label: "Details", value: exact(details), mono: true });
  return {
    title: prose(payload.title) ?? "Act in your apps",
    fields,
    choices: [
      {
        key: "allow",
        label: "Allow once",
        tone: "primary",
        allows: true,
        wider: false,
        decision: { approved: true },
      },
      { key: "deny", label: "Deny", tone: "secondary", allows: false, wider: false, decision: { approved: false } },
    ],
  };
}

function approveReject(): RequestChoice[] {
  return [
    { key: "approve", label: "Approve", tone: "primary", allows: true, wider: false, decision: { approved: true } },
    { key: "reject", label: "Reject", tone: "secondary", allows: false, wider: false, decision: { approved: false } },
  ];
}

/** Codex sends structured questions; other providers name the fields they want or send nothing usable. */
export function describeQuestions(payload: Record<string, unknown>): InputQuestion[] {
  if (Array.isArray(payload.questions)) {
    const questions = payload.questions
      .map(record)
      .filter((question): question is Record<string, unknown> => Boolean(text(question?.id)))
      .map((question) => {
        const options = (Array.isArray(question.options) ? question.options : [])
          .map(record)
          .filter((option): option is Record<string, unknown> => Boolean(text(option?.label)))
          .map((option) => ({
            label: text(option.label) ?? "",
            ...(text(option.description) ? { description: text(option.description) } : {}),
          }));
        const header = text(question.header);
        return {
          id: text(question.id) ?? "",
          ...(header ? { header } : {}),
          question: text(question.question) ?? header ?? "Answer",
          options,
          allowOther: options.length === 0 || question.isOther === true,
          secret: question.isSecret === true,
        };
      });
    if (questions.length > 0) return questions;
  }
  const fields = Array.isArray(payload.fields)
    ? payload.fields.filter((field): field is string => typeof field === "string" && field.length > 0)
    : [];
  const prompt = text(payload.title) ?? text(payload.prompt) ?? text(payload.question);
  if (fields.length > 0) {
    return fields.map((field) => ({
      id: field,
      question: fields.length === 1 && prompt ? prompt : field,
      options: [],
      allowOther: true,
      secret: false,
    }));
  }
  return [
    { id: "answer", question: prompt ?? "The agent needs an answer", options: [], allowOther: true, secret: false },
  ];
}

function commandText(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    const joined = value
      .filter((part): part is string => typeof part === "string")
      .map(quoted)
      .join(" ");
    return joined.trim() ? joined : undefined;
  }
  return text(value);
}

/** An argument with spaces or shell characters keeps its bounds, so the line reads as what runs. */
function quoted(part: string): string {
  return /^[\w@%+=:,./~-]+$/u.test(part) ? part : `'${part.replaceAll("'", "'\\''")}'`;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

/** Words an agent wrote, for a title or a label. */
function prose(value: unknown): string | undefined {
  const written = text(value);
  return written === undefined ? undefined : exact(written);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/**
 * The person approves what they read, so nothing is shortened, and a character that draws nothing, passes for a plain
 * space or reorders the text around it shows as its code.
 */
function exact(value: string): string {
  return value
    .replaceAll("\r\n", "\n")
    .replace(/[\p{Cc}\p{Cf}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/gu, (character) =>
      character === " " || character === "\n" || character === "\t"
        ? character
        : `\\u{${(character.codePointAt(0) ?? 0).toString(16)}}`,
    );
}
