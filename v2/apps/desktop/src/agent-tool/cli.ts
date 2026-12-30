import { resolve } from "node:path";

import { SecretReadResult } from "@zli-v2/contracts";

import type { ZliBrowserCall } from "../browser-tool/client.js";
import { runWithSecrets } from "./secretRun.js";

export const ZLI_CLI_HELP = `zli: work with the other agents in ZLI.

Usage:
  zli mcp                          Run as an MCP server over stdio.
  zli agents                       List the agents in this project with their names and ids.
                                   "you" is your own name and id.
      --all-projects               Also list agents in other projects.
  zli read <agent> [--limit <n>]   Show an agent's recent messages or terminal output.
  zli send <agent> <message>       Send a message to another agent.
      --as <you>                   Your own name or id, when agents share your worktree.
  zli start <provider> <task>      Start an agent on a task in a new worktree.
      --name <name>                Name the agent, such as bob, to use in place of its id.
      --terminal                   Run the agent's CLI in a terminal instead of a chat.
      --same-worktree              Top-level launches only. Sub-agents always use a separate worktree.
      --branch <name>              Branch name for the new worktree.
      --model <id>                 Model to use.
      --reasoning <level>          Reasoning effort level (e.g. low, medium, high).
      --account <name|id|usual>    Saved account to run under, or "usual" for default login.
      --as <you>                   Your own name or id, when agents share your worktree.
  zli connect <service> [reason]   Ask the person to connect a service such as github or linear.
  zli secret run <NAME:code>... -- <command>
                                   Run a command with saved secrets as environment variables.
                                   ZLI gives you the code in your chat when the person saves one.
                                   ZLI hides their values in the output.
  zli secret write <NAME:code>     Put a secret in the .env file its request named.
<agent> is a name or id from zli agents. An agent in another project can be named
alone when no agent in this project has the name, or written project/agent, or with
--project <name>. When Settings keep agents to their own project, ZLI asks the person
to allow it and the command waits for the answer.

An agent started with zli start is the caller's sub-agent. Its task says who started it
and how to reply. In a folder without Git, it works in the same folder.

ZLI knows the caller by its worktree. Agents that share one, such as every agent in a
folder without Git, sign messages and sub-agents only when they pass --as.

Options for every command:
  --cwd <dir>        Directory used to pick the ZLI worktree (default: current directory).
  --worktree <id>    Use this ZLI worktree id.
`;

export type ZliCommand =
  | { kind: "help" }
  | { kind: "mcp" }
  | { kind: "call"; action: string; input: Record<string, unknown> }
  | { kind: "secretrun"; refs: string[]; command: string[] };

export class ZliUsageError extends Error {}

const VALUE_FLAGS = new Set([
  "cwd",
  "worktree",
  "limit",
  "branch",
  "model",
  "reasoning",
  "account",
  "name",
  "project",
  "as",
]);
const BOOLEAN_FLAGS = new Set(["terminal", "same-worktree", "all-projects", "help"]);

/** Everything after `--` belongs to the command to run, so these are read apart from the other commands' options. */
function parseSecretArgs(argv: readonly string[]): ZliCommand {
  const [action, ...rest] = argv;
  if (action === "write" && rest.length === 1) return { kind: "call", action: "secretwrite", input: { ref: rest[0] } };
  if (action === "run") {
    const split = rest.indexOf("--");
    const refs = rest.slice(0, Math.max(split, 0));
    const command = rest.slice(split + 1);
    if (refs.length > 0 && command.length > 0) return { kind: "secretrun", refs, command };
  }
  throw new ZliUsageError(
    "Use zli secret run <NAME:code>... -- <command> or zli secret write <NAME:code>. ZLI never prints a secret.",
  );
}

export function parseZliArgs(argv: readonly string[]): ZliCommand {
  if (argv[0] === "secret" && argv[1] !== "--help" && argv[1] !== "-h") return parseSecretArgs(argv.slice(1));
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index] ?? "";
    if (argument === "-h") {
      flags.set("help", true);
      continue;
    }
    if (argument === "--") {
      positional.push(...argv.slice(index + 1));
      break;
    }
    if (!argument.startsWith("--")) {
      positional.push(argument);
      continue;
    }
    const [name = "", inline] = argument.slice(2).split(/=(.*)/su);
    if (BOOLEAN_FLAGS.has(name)) flags.set(name, true);
    else if (VALUE_FLAGS.has(name)) {
      const value = inline ?? argv[++index];
      if (value === undefined) throw new ZliUsageError(`--${name} needs a value.`);
      flags.set(name, value);
    } else throw new ZliUsageError(`Unknown option --${name}.`);
  }
  const [command, ...rest] = positional;
  if (flags.has("help") || command === undefined || command === "help") return { kind: "help" };
  if (command === "mcp") return { kind: "mcp" };

  const text = (name: string) => {
    const value = flags.get(name);
    return typeof value === "string" ? value : undefined;
  };
  const need = (value: string | undefined, what: string) => {
    if (value === undefined || value.trim() === "") throw new ZliUsageError(`${command} needs ${what}.`);
    return value;
  };
  const input: Record<string, unknown> = {};
  if (text("cwd") !== undefined) input.cwd = resolve(text("cwd") ?? ".");
  if (text("worktree") !== undefined) input.worktreeId = text("worktree");

  switch (command) {
    case "agents":
    case "list":
      if (flags.has("all-projects")) input.allProjects = true;
      return { kind: "call", action: "agentlist", input };
    case "read": {
      input.agent = need(rest[0], "an agent name or id");
      if (text("project") !== undefined) input.project = text("project");
      const limit = text("limit");
      if (limit !== undefined) {
        const parsed = Number(limit);
        if (!Number.isInteger(parsed) || parsed < 1) throw new ZliUsageError("--limit must be a whole number above 0.");
        input.limit = parsed;
      }
      return { kind: "call", action: "agentread", input };
    }
    case "send":
      input.agent = need(rest[0], "an agent name or id");
      if (text("project") !== undefined) input.project = text("project");
      input.text = need(rest.slice(1).join(" ").trim() || undefined, "a message");
      if (text("as") !== undefined) input.as = text("as");
      return { kind: "call", action: "agentsend", input };
    case "start":
      input.provider = need(rest[0], "a provider such as codex or claude-code");
      input.prompt = need(rest.slice(1).join(" ").trim() || undefined, "a task");
      if (flags.has("terminal")) input.mode = "terminal";
      if (flags.has("same-worktree")) input.worktree = "same";
      if (text("branch") !== undefined) input.branch = text("branch");
      if (text("model") !== undefined) input.model = text("model");
      if (text("reasoning") !== undefined) input.reasoning = text("reasoning");
      if (text("account") !== undefined) input.account = text("account");
      if (text("name") !== undefined) input.name = text("name");
      if (text("as") !== undefined) input.as = text("as");
      return { kind: "call", action: "agentstart", input };
    case "connect": {
      input.service = need(rest[0], "a service such as github or linear");
      const reason = rest.slice(1).join(" ").trim();
      if (reason) input.reason = reason;
      return { kind: "call", action: "agentconnect", input };
    }
    default:
      throw new ZliUsageError(`Unknown command ${command}. Run zli --help.`);
  }
}

export type ZliIo = {
  readonly stdout: (text: string | Buffer) => void;
  readonly stderr: (text: string | Buffer) => void;
};

/** Runs one command and returns the exit code. Terminal output prints as text; everything else as JSON. */
export async function runZli(command: ZliCommand, call: ZliBrowserCall, io: ZliIo): Promise<number> {
  if (command.kind === "help") {
    io.stdout(ZLI_CLI_HELP);
    return 0;
  }
  if (command.kind === "mcp") throw new Error("Use serveMcpOverStdio for the mcp command.");
  try {
    if (command.kind === "secretrun") {
      const { values } = SecretReadResult.parse(await call("secretread", { refs: command.refs }));
      return await runWithSecrets(command.command, values, { stdout: io.stdout, stderr: io.stderr });
    }
    const result = await call(command.action, command.input);
    const output = !isRecord(result)
      ? undefined
      : typeof result.output === "string"
        ? result.output
        : command.action === "agentconnect" && typeof result.message === "string"
          ? result.message
          : undefined;
    io.stdout(output !== undefined ? `${output}\n` : `${JSON.stringify(result ?? null, null, 2)}\n`);
    return 0;
  } catch (cause) {
    io.stderr(`${cause instanceof Error ? cause.message : String(cause)}\n`);
    return 1;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
