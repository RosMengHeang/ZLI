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

export type ApprovalView = {
  title: string;
  fields: RequestField[];
  choices: RequestChoice[];
  /** The agent did not say what it would do, so the person has to look for it in the chat. */
  silent: boolean;
};
type RawView = Omit<ApprovalView, "silent"> & { silent?: boolean };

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

const MORE_ACCESS = "Allow more access";
const TURN_ACCESS: Omit<RequestChoice, "key" | "decision"> = {
  label: "Approve for this turn",
  tone: "primary",
  allows: true,
  wider: true,
  detail: "Keeps this access until the agent finishes this turn.",
};

export function describeApproval(provider: string, payload: Record<string, unknown>): ApprovalView {
  const view = rawView(provider, payload);
  return { ...view, silent: view.silent ?? (view.fields.length <= 1 && !view.fields.some((field) => field.mono)) };
}

function rawView(provider: string, payload: Record<string, unknown>): RawView {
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

function codexApproval(payload: Record<string, unknown>): RawView {
  const command = commandText(payload.command);
  const server = prose(payload.serverName);
  const rows = new Rows();
  if (server) rows.push("Server", server);
  // Approving an MCP server's form answers it with these values; the person has not typed any. They come before the
  // server's own words, which could otherwise pass for this row.
  const formValues = record(payload.formValues) ?? {};
  if (Object.keys(formValues).length > 0) rows.add("Approve sends", formValues);
  const message = prose(payload.message);
  if (message) rows.push("Request", message, false);
  if (command) rows.push("Command", exact(command));
  const changes = Array.isArray(payload.fileChanges) ? payload.fileChanges : [];
  for (const change of changes) addFileChange(rows, change);
  const cwd = text(payload.cwd);
  if (cwd) rows.push("In", exact(cwd));
  const host = networkHost(payload);
  if (host) rows.push("Network", exact(host));
  const root = text(payload.grantRoot);
  if (root) rows.push("Write access to", exact(root));
  // What an MCP tool is called with, and the access a request asks for, are part of what is being approved. Only
  // Codex's own prompt for a tool call says what the input is; any other server can put anything there.
  const meta = record(payload._meta);
  if (meta?.codex_approval_kind === "mcp_tool_call") rows.add("Input", meta.tool_params ?? undefined);
  rows.add("Access", payload.permissions ?? undefined);
  rows.add("Extra access", payload.additionalPermissions ?? undefined);
  const reason = prose(payload.reason);
  if (reason) rows.push("Reason", reason, false);
  const offered = Array.isArray(payload.availableDecisions)
    ? payload.availableDecisions.filter(
        (value): value is string => typeof value === "string" && value in CODEX_DECISIONS,
      )
    : ["accept", "acceptForSession", "decline"];
  const title = codexTitle(payload, command, server);
  // Codex has no answer that grants access for one step only: the shortest lasts until the turn ends.
  const known = title === MORE_ACCESS ? { ...CODEX_DECISIONS, accept: TURN_ACCESS } : CODEX_DECISIONS;
  const choices = (offered.length > 0 ? offered : ["accept", "decline"]).flatMap((decision): RequestChoice[] => {
    const choice = known[decision];
    if (!choice) return [];
    const detail = decision === "acceptForSession" ? codexSessionScope(title) : choice.detail;
    return [{ key: decision, ...choice, ...(detail ? { detail } : {}), decision: { decision } }];
  });
  return {
    title,
    fields: rows.fields,
    choices,
    // The folder it may write to says nothing about what it writes.
    ...(title === "Change files" && changes.length === 0 ? { silent: true } : {}),
  };
}

/** One file Codex wants to change: the whole text of a new one, or the diff of an edited one. */
function addFileChange(rows: Rows, change: unknown): void {
  const entry = record(change);
  const path = text(entry?.path);
  if (!entry || !path) {
    rows.add("File change", change);
    return;
  }
  const kind = record(entry.kind);
  const type = kind?.type ?? entry.kind;
  if (type === "delete") {
    rows.push("Delete file", exact(path));
    return;
  }
  rows.push(type === "add" ? "New file" : "File", exact(path));
  const target = text(kind?.move_path);
  if (target) rows.push("Move to", exact(target));
  if (typeof entry.diff !== "string") return;
  if (type === "add") rows.push("Content", visible(entry.diff, "(empty file)"));
  // A move alone has no lines to show.
  else if (entry.diff || !target) rows.push("Edit", visible(entry.diff));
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
  if (record(payload.permissions)) return MORE_ACCESS;
  if (!command && networkHost(payload)) return "Allow network access";
  return command ? "Run a command" : "Change files";
}

function acpApproval(payload: Record<string, unknown>): RawView {
  const title = prose(payload.toolName) ?? "Use a tool";
  const input = record(payload.input) ?? {};
  const rows = inputRows(input);
  // The agent's own title may name only the file.
  if (payload.kind === "delete") rows.push("Action", "Delete", false);
  const paths = addContent(rows, input, payload.content);
  for (const location of Array.isArray(payload.locations) ? payload.locations : []) {
    const path = text(record(location)?.path);
    if (!path || paths.has(path)) continue;
    paths.add(path);
    rows.push("Location", exact(path));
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
  // Where an edit happens is not what it changes. Only these say everything with a place.
  const place = typeof payload.kind === "string" && ["read", "search"].includes(payload.kind);
  const silent = !place && rows.fields.every(({ label }) => PLACES.test(label));
  return {
    title,
    ...(silent ? { silent } : {}),
    fields: rows.fields,
    choices: choices.length > 0 ? choices : approveReject(),
  };
}

const PLACES = /^(?:File|Notebook|Path|Location)(?: \d+)?$/u;

/**
 * What an ACP agent says its call does: file edits as text replaced and text written, and any notes. Returns the
 * files shown. An edit is left out only when it is the one edit and the input spells out the same one, file and text.
 */
function addContent(rows: Rows, input: Record<string, unknown>, content: unknown): Set<string> {
  const file = inputFile(input);
  const paths = new Set(file ? [file] : []);
  if (!Array.isArray(content)) return paths;
  const only = content.filter((entry) => record(entry)?.type === "diff").length === 1;
  for (const entry of content) {
    const item = record(entry);
    const block = record(item?.content);
    if (item?.type === "diff" && typeof item.newText === "string") {
      const path = text(item.path);
      const sameFile = only && path !== undefined && path === file;
      if (path && !sameFile) rows.push("File", exact(path));
      if (path) paths.add(path);
      if (typeof item.oldText !== "string") {
        if (!(sameFile && input.content === item.newText)) rows.push("Content", visible(item.newText, "(empty file)"));
      } else if (!(sameFile && input.old_string === item.oldText && input.new_string === item.newText)) {
        rows.push("Replace", visible(item.oldText, "(nothing)"));
        rows.push("With", visible(item.newText, "(nothing)"));
      }
    } else if (block?.type === "text" && typeof block.text === "string") {
      rows.add("Details", block.text);
    } else {
      // An image or a sound is named by its size, since its bytes say nothing to a reader.
      const data = typeof block?.data === "string" ? { data: `${block.data.length} characters` } : undefined;
      rows.add("Details", data ? { ...block, ...data } : entry);
    }
  }
  return paths;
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
): RawView {
  const command = text(input.command);
  const file = inputFile(input);
  const names = [
    ...new Set((others.length > 1 ? others.map((tool) => tool.toolName) : [toolName]).map(toolLabel)),
  ].join(", ");
  const title =
    others.length > 1
      ? `Use ${others.length} tools`
      : // A server names its tools and inputs as it likes, so its tool is never told as ZLI's own words for one.
        MCP_TOOL.test(toolName)
        ? `Use ${toolLabel(toolName)}`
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
            const { fields } = inputRows(tool.input);
            const name = `${index + 1}. ${toolLabel(tool.toolName)}`;
            return fields.length > 0
              ? fields.map((field) => ({ ...field, label: `${name} ${field.label.toLowerCase()}` }))
              : [{ label: name, value: "No details given" }];
          })
        : inputRows(input).fields,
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

const MCP_TOOL = /^mcp__(.+?)__(.+)$/u;

/** "mcp__github__create_issue" reads "create_issue (github)": the tool, then the server it comes from. */
function toolLabel(toolName: string): string {
  const mcp = MCP_TOOL.exec(toolName);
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

/** The file a tool's input names as its own. */
function inputFile(input: Record<string, unknown>): string | undefined {
  return text(input.file_path) ?? text(input.notebook_path) ?? text(input.path);
}

/** Everything the tool is called with: the inputs with a plain name first, then the rest under their own names. */
function inputRows(input: Record<string, unknown>, rows = new Rows()): Rows {
  const shown = new Set<string>();
  for (const { key, label, mono } of INPUT_FIELDS) {
    const value = key === "command" ? commandText(input[key]) : text(input[key]);
    if (!value) continue;
    shown.add(key);
    rows.push(label, exact(value), mono);
  }
  if (typeof input.old_string === "string" && typeof input.new_string === "string") {
    shown.add("old_string").add("new_string");
    rows.push("Replace", visible(input.old_string, "(nothing)"));
    rows.push("With", visible(input.new_string, "(nothing)"));
  }
  if (typeof input.content === "string") {
    shown.add("content");
    rows.push("Content", visible(input.content, "(empty file)"));
  }
  for (const [key, value] of Object.entries(input)) if (!shown.has(key)) rows.add(inputLabel(key), value);
  return rows;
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

/** The rows of one request. Labels tell them apart, so a repeated one is numbered: "File", "File 2". */
class Rows {
  readonly fields: RequestField[] = [];
  private readonly counts = new Map<string, number>();
  private readonly labels = new Set<string>();

  push(label: string, value: string, mono = true): void {
    let count = this.counts.get(label) ?? 0;
    let unique: string;
    do {
      count += 1;
      unique = count === 1 ? label : `${label} ${count}`;
    } while (this.labels.has(unique));
    this.counts.set(label, count);
    this.labels.add(unique);
    this.fields.push(mono ? { label: unique, value, mono } : { label: unique, value });
  }

  /** Any value in full, structures as JSON. An empty one shows too: clearing a field can be the whole point. */
  add(label: string, value: unknown): void {
    if (value === undefined) return;
    const line = JSON.stringify(value);
    this.push(
      label,
      visible(typeof value === "string" ? value : line.length <= 60 ? line : JSON.stringify(value, null, 2)),
    );
  }
}

/** Text as it is, except that nothing and bare whitespace are written out. */
function visible(value: string, empty = '""'): string {
  if (value === "") return empty;
  return exact(value.trim() ? value : JSON.stringify(value));
}

/**
 * A buddy wants to act in one of the person's connected apps (send, post, change, delete, or run code there).
 * ZLI's own relay asks, whatever the agent, so the card reads the same for every buddy: where, what, and everything
 * the held call passes, since ZLI runs that call as it is.
 */
function appActionApproval(payload: Record<string, unknown>): RawView {
  const rows = new Rows();
  const apps = prose(payload.apps);
  if (apps) rows.push("In", apps, false);
  const actions = text(payload.actions);
  if (actions) rows.push("Action", exact(actions));
  inputRows(record(record(payload.call)?.params) ?? {}, rows);
  return {
    title: prose(payload.title) ?? "Act in your apps",
    fields: rows.fields,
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
    if (value.length === 0) return undefined;
    // Only words make a command line; anything else in the list shows as it was sent.
    return value.every((part) => typeof part === "string")
      ? value.map(quoted).join(" ")
      : JSON.stringify(value, null, 2);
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
