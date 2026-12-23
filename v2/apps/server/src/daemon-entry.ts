import { timingSafeEqual } from "node:crypto";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { basename, delimiter, dirname, isAbsolute } from "node:path";

import { AccountId, TERMINAL_DAEMON_VERSION, TerminalId, WorktreeId } from "@zli-v2/contracts";
import { API_KEY_ENV, CONFIG_DIR_ENV } from "./accounts/accountEnv.js";
import { browserToolConfigFromEnv } from "./browser-tool/browserTool.js";
import { ToolHostProcess } from "./browser-tool/toolHostProcess.js";

import { DaemonLifecycle } from "./daemon/DaemonLifecycle.js";
import { isMainModule } from "./remote/hostBundle.js";
import { NodePtyFactory } from "./terminal/NodePtyFactory.js";
import { type TerminalAttachment, TerminalService } from "./terminal/TerminalService.js";
import { TerminalCwdError } from "./terminal/terminalCwd.js";

const daemonEndpointFileMode = 0o600;
const protocolVersion = Number.parseInt(process.env.ZLI_DAEMON_PROTOCOL_VERSION ?? "1", 10);
const daemonVersion = process.env.ZLI_DAEMON_VERSION ?? TERMINAL_DAEMON_VERSION;
const token = process.env.ZLI_DAEMON_TOKEN;
const endpointPath = process.env.ZLI_DAEMON_ENDPOINT_PATH;
delete process.env.ZLI_DAEMON_TOKEN;
delete process.env.ZLI_DAEMON_ENDPOINT_PATH;

const HELLO_TIMEOUT_MS = 5_000;
const MAX_UNAUTHENTICATED_BYTES = 64 * 1024;
const MAX_LINE_BYTES = 16 * 1024 * 1024;
/** Output waiting for an app that has stopped reading. Past this the daemon sends it later, from the history. */
const MAX_UNSENT_BYTES = 4 * 1024 * 1024;
let terminalHost: ToolHostProcess | undefined;

type Client = {
  socket: Socket;
  authenticated: boolean;
  subscriptions: Map<string, { close(): void }>;
  onAuthenticated?: () => void;
};

function secureEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left);
  const rightBytes = Buffer.from(right);
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}

async function main(): Promise<void> {
  if (!token || !endpointPath) throw new Error("Terminal daemon environment is incomplete.");
  const tools = browserToolConfigFromEnv();
  delete process.env.ZLI_BROWSER_CONTROL_FILE;
  if (tools?.toolHostScript && process.env.ZLI_TOOL_HOST !== "0") {
    terminalHost = new ToolHostProcess(
      { ...tools, toolHostScript: tools.toolHostScript },
      `${endpointPath}.tools.json`,
    );
  }
  const terminals = new TerminalService(new NodePtyFactory());
  const lifecycle = new DaemonLifecycle({
    terminals,
    exit: () => {
      terminalHost?.stop();
      server.close();
      // Gives the shutdown reply time to reach the app before the process ends.
      setTimeout(() => process.exit(0), 100);
    },
  });
  const server = createServer((socket) => accept(socket, terminals, lifecycle));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Terminal daemon did not bind.");
  const endpoint = {
    protocolVersion,
    daemonVersion,
    pid: process.pid,
    host: "127.0.0.1",
    port: address.port,
    token,
  };
  await writeDaemonEndpointFile(endpointPath, JSON.stringify(endpoint));
}

export async function writeDaemonEndpointFile(endpointPath: string, contents: string): Promise<void> {
  await mkdir(dirname(endpointPath), { recursive: true });
  try {
    await chmod(endpointPath, daemonEndpointFileMode);
  } catch (error) {
    if (typeof error !== "object" || error === null || !("code" in error) || error.code !== "ENOENT") throw error;
  }
  await writeFile(endpointPath, contents, { encoding: "utf8", mode: daemonEndpointFileMode });
  await chmod(endpointPath, daemonEndpointFileMode);
}

export function accept(socket: Socket, terminals: TerminalService, lifecycle?: DaemonLifecycle): void {
  const helloTimer = setTimeout(() => {
    if (!client.authenticated) {
      send(socket, { type: "error", message: "unauthorized" });
      socket.end();
    }
  }, HELLO_TIMEOUT_MS);
  const client: Client = {
    socket,
    authenticated: false,
    subscriptions: new Map(),
    onAuthenticated: () => clearTimeout(helloTimer),
  };
  socket.setEncoding("utf8");
  socket.on("error", () => socket.destroy());
  let buffer = "";
  socket.on("data", (chunk: string) => {
    buffer += chunk;
    const limit = client.authenticated ? MAX_LINE_BYTES : MAX_UNAUTHENTICATED_BYTES;
    if (Buffer.byteLength(buffer, "utf8") > limit && !buffer.includes("\n")) {
      buffer = "";
      send(socket, { type: "error", message: "frame-too-large" });
      socket.end();
      return;
    }
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (Buffer.byteLength(line, "utf8") > limit) {
        send(socket, { type: "error", message: "frame-too-large" });
        socket.end();
        return;
      }
      void handle(client, terminals, line, lifecycle);
      newline = buffer.indexOf("\n");
    }
  });
  socket.on("close", () => {
    clearTimeout(helloTimer);
    for (const subscription of client.subscriptions.values()) subscription.close();
    client.subscriptions.clear();
    if (client.authenticated) lifecycle?.clientDisconnected();
  });
}

async function handle(
  client: Client,
  terminals: TerminalService,
  line: string,
  lifecycle: DaemonLifecycle | undefined,
): Promise<void> {
  let request: Record<string, unknown>;
  try {
    request = JSON.parse(line) as Record<string, unknown>;
  } catch {
    send(client.socket, { type: "error", message: "invalid-json" });
    return;
  }
  if (!client.authenticated) {
    const providedToken = typeof request.token === "string" ? request.token : "";
    if (
      request.type !== "hello" ||
      !token ||
      !secureEqual(providedToken, token) ||
      request.protocolVersion !== protocolVersion
    ) {
      send(client.socket, { type: "error", message: "unauthorized" });
      client.socket.end();
      return;
    }
    client.authenticated = true;
    client.onAuthenticated?.();
    lifecycle?.clientConnected();
    send(client.socket, { type: "hello", protocolVersion });
    return;
  }
  try {
    switch (request.type) {
      case "tools.endpoint":
        send(client.socket, { type: "result", ...(await terminalHost?.endpoint()) });
        return;
      case "shutdown":
        if (!lifecycle) {
          send(client.socket, { type: "error", message: "unsupported-request" });
          return;
        }
        await lifecycle.stopTerminals();
        send(client.socket, { type: "result", accepted: true });
        lifecycle.exit();
        return;
      case "ping":
        send(client.socket, { type: "pong" });
        return;
      case "inventory":
      case "terminal.list":
        send(client.socket, { type: "result", terminals: terminals.list() });
        return;
      case "terminal.create": {
        if (request.argv !== undefined) throw new Error("Terminal launch does not accept argv.");
        const args = readLaunchArgs(request.args);
        const envOverrides = readEnvOverrides(request.envOverrides, request.worktreeId);
        const pathPrepend = readPathPrepend(request.pathPrepend);
        const worktreePath = request.worktreePath;
        const cwd = request.cwd;
        const shell = request.shell;
        if (typeof worktreePath !== "string" || typeof cwd !== "string" || typeof shell !== "string") {
          throw new TerminalCwdError();
        }
        send(client.socket, {
          type: "result",
          terminal: await terminals.create({
            terminalId: TerminalId.parse(request.terminalId),
            worktreeId: WorktreeId.parse(request.worktreeId),
            worktreePath,
            cwd,
            shell,
            ...(args ? { args } : {}),
            ...(envOverrides ? { envOverrides } : {}),
            ...(pathPrepend ? { pathPrepend } : {}),
            cols: Number(request.cols),
            rows: Number(request.rows),
            title: String(request.title),
          }),
        });
        return;
      }
      case "terminal.write":
        terminals.write(TerminalId.parse(request.terminalId), String(request.data));
        send(client.socket, { type: "result", accepted: true });
        return;
      case "terminal.resize":
        terminals.resize(TerminalId.parse(request.terminalId), Number(request.cols), Number(request.rows));
        send(client.socket, { type: "result", accepted: true });
        return;
      case "terminal.stop":
        terminals.stop(TerminalId.parse(request.terminalId), { force: request.force === true });
        send(client.socket, { type: "result", accepted: true });
        return;
      case "terminal.attach": {
        const terminalId = TerminalId.parse(request.terminalId);
        const attachment = terminals.attach(terminalId, Number(request.afterSequence ?? 0));
        client.subscriptions.get(terminalId)?.close();
        client.subscriptions.set(terminalId, attachment.subscription);
        send(client.socket, { type: "snapshot", snapshot: attachment.snapshot });
        // The app keeps its own copy of the output, so once it hears of the exit the daemon's copy can go.
        void streamTerminal(client, terminals, terminalId, attachment);
        return;
      }
      default:
        send(client.socket, { type: "error", message: "unsupported-request" });
    }
  } catch (error) {
    send(client.socket, {
      type: "error",
      message: error instanceof Error ? error.message : "daemon-request-failed",
    });
  }
}

async function streamTerminal(
  client: Client,
  terminals: TerminalService,
  terminalId: TerminalId,
  attachment: TerminalAttachment,
): Promise<void> {
  const { socket } = client;
  let { subscription } = attachment;
  let sent = attachment.snapshot.nextSequence;
  while (!socket.destroyed) {
    if (socket.writableLength > MAX_UNSENT_BYTES) await drained(socket);
    let message = await subscription.next();
    if (message?.kind === "snapshot_required") {
      // The app fell behind and its queue was cut short. The history still holds all it can scroll back to.
      const missed = attachAgain(terminals, terminalId, sent);
      for (const chunk of missed?.snapshot.chunks ?? []) {
        send(socket, { type: "terminal", message: { kind: "chunk", chunk } });
        sent = chunk.sequence;
      }
      if (missed && terminals.get(terminalId).status === "running") {
        subscription.close();
        subscription = missed.subscription;
        client.subscriptions.set(terminalId, subscription);
        continue;
      }
      // Only the exit is left, and it went to the first subscription.
      missed?.subscription.close();
      message = await subscription.next();
    }
    if (!message) return;
    send(socket, { type: "terminal", message });
    if (message.kind === "chunk") sent = message.chunk.sequence;
    if (message.kind === "exit") {
      if (!socket.destroyed) terminals.release(terminalId);
      return;
    }
  }
}

/** Undefined once the terminal has ended and another app's connection already released it. */
function attachAgain(
  terminals: TerminalService,
  terminalId: TerminalId,
  afterSequence: number,
): TerminalAttachment | undefined {
  try {
    return terminals.attach(terminalId, afterSequence);
  } catch {
    return undefined;
  }
}

function drained(socket: Socket): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      socket.off("drain", done);
      socket.off("close", done);
      resolve();
    };
    socket.on("drain", done);
    socket.on("close", done);
  });
}

const MAX_LAUNCH_ARGS = 32;
const MAX_LAUNCH_ARG_LENGTH = 4_000;
const MAX_PATH_LENGTH = 1_000;
/** Windows holds at most 32,767 characters in one variable. */
const MAX_MCP_ENV_LENGTH = 32_000;

/**
 * Terminal capability hints, the browser tool's variables, and the worktree's Metro port. Each value is checked narrowly:
 * anything looser could redirect the child's tools.
 */
const ENV_OVERRIDE_RULES: Record<string, (value: string, worktreeId: unknown) => boolean> = {
  TERM: (value) => value.length <= 100,
  COLORTERM: (value) => value.length <= 100,
  ZLI_WORKTREE_ID: (value, worktreeId) => value === worktreeId,
  ZLI_TOOL_HOST_BEARER: (value) => /^[\w-]{43}$/u.test(value),
  ZLI_BROWSER_CONTROL_FILE: (value) => value.length <= MAX_PATH_LENGTH && isAbsolute(value),
  OPENCODE_CONFIG_CONTENT: (value) => value.length <= 16_000 && isJsonObject(value),
  ZLI_METRO_PORT: isPortValue,
  RCT_METRO_PORT: isPortValue,
  // An agent on a saved account: its own config folder inside ZLI's accounts folder, or its API key.
  ...Object.fromEntries(Object.values(CONFIG_DIR_ENV).map((name) => [name, isAccountDir])),
  ...Object.fromEntries(Object.values(API_KEY_ENV).map((name) => [name, isApiKey])),
  GROK_DISABLE_AUTOUPDATER: (value) => value === "1",
  // Goose's permission mode, and Kimi's trust for a folder the person already trusted in ZLI.
  GOOSE_MODE: (value) => value === "auto" || value === "smart_approve" || value === "chat",
  KIMI_CODE_TRUST_WORKSPACE: (value) => value === "1",
};

/**
 * What ZLI's own MCP bridge and Codex read for one launch: where to ask for a sign-in, the connected apps' headers, a
 * local server's settings, or a header value. Only names ZLI makes up are taken, so a server's settings cannot set
 * a variable such as NODE_OPTIONS on the agent.
 */
function mcpEnvRule(name: string): ((value: string) => boolean) | undefined {
  if (name === "ZLI_CONNECT_HEADERS" || /^ZLI_(?:CONNECT_SIGN_IN_\w{1,200}|MCP_SPEC_\d{1,3})$/u.test(name)) {
    return (value) => value.length <= MAX_MCP_ENV_LENGTH && isJsonObject(value);
  }
  if (/^ZLI_MCP_HEADER_\d{1,3}$/u.test(name)) {
    return (value) => value.length <= MAX_MCP_ENV_LENGTH && !/[\r\n]/u.test(value);
  }
  return undefined;
}

/** A saved account's folder: an absolute path whose parent is ZLI's accounts folder, named by the account id. */
function isAccountDir(value: string): boolean {
  return (
    value.length <= MAX_PATH_LENGTH &&
    isAbsolute(value) &&
    basename(dirname(value)) === "accounts" &&
    AccountId.safeParse(basename(value)).success
  );
}

/** One printable token with no spaces, as API keys are. */
function isApiKey(value: string): boolean {
  return value.length <= 4_000 && /^[\x21-\x7e]+$/u.test(value);
}

/** A TCP port a user process may listen on, written as digits only. */
function isPortValue(value: string): boolean {
  return /^[0-9]{4,5}$/u.test(value) && Number(value) >= 1024 && Number(value) <= 65535;
}

function readLaunchArgs(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    value.length > MAX_LAUNCH_ARGS ||
    !value.every((arg) => typeof arg === "string" && arg.length <= MAX_LAUNCH_ARG_LENGTH && !arg.includes("\0"))
  ) {
    throw new Error("Terminal launch arguments are invalid.");
  }
  return value.length > 0 ? [...(value as string[])] : undefined;
}

export function readEnvOverrides(value: unknown, worktreeId: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Terminal environment overrides are invalid.");
  }
  const overrides: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    const rule = Object.hasOwn(ENV_OVERRIDE_RULES, key) ? ENV_OVERRIDE_RULES[key] : mcpEnvRule(key);
    if (!rule || typeof entry !== "string" || entry.includes("\0") || !rule(entry, worktreeId)) {
      throw new Error(`Terminal environment override is not allowed: ${key}`);
    }
    overrides[key] = entry;
  }
  return overrides;
}

/** One absolute directory put first on PATH, used for the zli-browser shell shim. */
function readPathPrepend(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "string" ||
    value.length > MAX_PATH_LENGTH ||
    !isAbsolute(value) ||
    value.includes(delimiter) ||
    value.includes("\0")
  ) {
    throw new Error("Terminal PATH addition is invalid.");
  }
  return value;
}

function isJsonObject(value: string): boolean {
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

function send(socket: Socket, message: unknown): void {
  if (!socket.destroyed) socket.write(`${JSON.stringify(message)}\n`);
}

if (isMainModule(import.meta.url)) {
  void main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    process.exitCode = 1;
  });
}
