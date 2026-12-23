import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { clearTimeout, setTimeout } from "node:timers";
import type { AgentOptions, Run, SDKAgent } from "@cursor/sdk";
import { type CursorProviderEvent, type CursorTranscriptTurn, trackTask } from "./client.js";
import { onlyCursorNetwork, withoutNetworkLimit } from "./cursorNetwork.js";
import type { CursorPermissionMode } from "./protocol.js";
import { type ProjectFiles, readOnlyTree } from "./readOnlyTree.js";
import type { CursorToolUpdate } from "./schema.js";

export const SDK_SESSION_PREFIX = "grok-build:";
const AUTO_MODEL = "auto";

async function store(dir: string) {
  const { FileCredentialStore } = await import("@cursor/sdk");
  return new FileCredentialStore(join(dir, "grok-build.json"));
}

export async function grokBuildSignIn(dir: string, signal: AbortSignal, show: (url: string) => void) {
  const { Cursor } = await import("@cursor/sdk");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const credentials = await store(dir);
  signal.throwIfAborted();
  await Cursor.auth.login({
    apiKeyName: "ZLI",
    signal,
    openBrowser: false,
    onLoginUrl: show,
    store: credentials,
  });
}

export async function grokBuildSignOut(dir: string) {
  const { Cursor } = await import("@cursor/sdk");
  await Cursor.auth.logout({ store: await store(dir) });
}

export async function grokBuildAccount(dir: string, key?: string) {
  if (key?.trim()) return { apiKey: key.trim(), method: "api-key" as const };
  const credentials = await (await store(dir)).load();
  if (!credentials || (credentials.apiKeyExpiresAtMs !== undefined && credentials.apiKeyExpiresAtMs <= Date.now())) {
    return undefined;
  }
  return { apiKey: credentials.apiKey, method: "subscription" as const, email: credentials.email };
}

export async function grokBuildCatalog(dir: string, key?: string) {
  const account = await grokBuildAccount(dir, key);
  if (!account) return { login: { status: "signed-out" as const } };
  const { Cursor, AuthenticationError } = await import("@cursor/sdk");
  const login = {
    status: "signed-in" as const,
    method: account.method,
    ...(account.email ? { email: account.email } : {}),
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const models = await Promise.race([
      Cursor.models.list({ apiKey: account.apiKey }),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), 6000);
      }),
    ]);
    return {
      login,
      models: models?.map(({ id, displayName }) => ({
        id,
        label: displayName || id,
        // Auto is what a chat runs when no model is picked, so the picker shows it once, as the default.
        ...(id === AUTO_MODEL ? { isDefault: true } : {}),
      })),
    };
  } catch (error) {
    if (error instanceof AuthenticationError) return { login: { status: "signed-out" as const } };
    return { login };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The SDK refuses a local agent without a model, so a chat that names none runs on Auto, or on the first model
 * offered when the list has no Auto. A list that fails, hangs or comes back empty still gets Auto, so a turn
 * never waits on it for long.
 */
async function defaultModel(apiKey: string) {
  const { Cursor } = await import("@cursor/sdk");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const models = await Promise.race([
      Cursor.models.list({ apiKey }),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), 6000);
      }),
    ]);
    const auto = models?.find(({ id, aliases }) => id === AUTO_MODEL || aliases?.includes(AUTO_MODEL));
    return (auto ?? models?.[0])?.id ?? AUTO_MODEL;
  } catch {
    return AUTO_MODEL;
  } finally {
    clearTimeout(timer);
  }
}

type Options = {
  cwd: string;
  dir: string;
  apiKey?: string | undefined;
  model?: string;
  permissionMode?: CursorPermissionMode;
  resumeSessionId?: string;
  mcpServers: NonNullable<AgentOptions["mcpServers"]>;
  /** What a read-only chat reads the project through. Without it, a read-only chat does not start. */
  files?: ProjectFiles;
};

type AgentHandle = Pick<SDKAgent, "agentId" | "send" | "close">;
type Connect = (options: AgentOptions, id?: string) => Promise<AgentHandle>;

/** The folder a packaged ZLI keeps its app in. A runtime on a remote host or in development has none. */
function packagedResources(): string | undefined {
  if (!("resourcesPath" in process) || typeof process.resourcesPath !== "string") return undefined;
  return existsSync(join(process.resourcesPath, "app.asar")) ? process.resourcesPath : undefined;
}

/**
 * A program from Cursor's platform package that a packaged ZLI carries. The SDK looks for it inside app.asar, where no
 * file counts as executable, and finds nothing. Cursor publishes no package for Windows on ARM, which runs x64 programs.
 */
export function packagedHelper(
  resources: string,
  name: "rg" | "cursorsandbox",
  { platform, arch }: Pick<NodeJS.Process, "platform" | "arch"> = process,
): string | undefined {
  const file = platform === "win32" ? `sdk-win32-x64/bin/${name}.exe` : `sdk-${platform}-${arch}/bin/${name}`;
  const path = join(resources, "app.asar.unpacked/node_modules/@cursor", file);
  return existsSync(path) ? path : undefined;
}

/**
 * Every chat but a full-access one runs its commands in the SDK's sandbox, which Windows does not have. Full-access
 * chats name the helper too, because the SDK keeps one per process and refuses a chat that names another. A chat that
 * needs a missing helper fails, and never runs without the sandbox.
 */
function sandboxOptions(permission: CursorPermissionMode) {
  if (process.platform === "win32") return { enabled: false };
  const enabled = permission !== "full-access";
  const resources = packagedResources();
  if (!resources || process.env.CURSOR_SDK_SANDBOX_BINARY?.trim()) return { enabled };
  const binaryPath = packagedHelper(resources, "cursorsandbox");
  if (enabled && !binaryPath) {
    throw new Error("Grok Build's sandbox is missing from this copy of ZLI. Install ZLI again to use this chat.");
  }
  return { enabled, ...(binaryPath ? { binaryPath } : {}) };
}

async function connect(options: AgentOptions, id?: string) {
  const resources = packagedResources();
  if (resources && !process.env.CURSOR_RIPGREP_PATH) {
    const ripgrep = packagedHelper(resources, "rg");
    if (ripgrep) process.env.CURSOR_RIPGREP_PATH = ripgrep;
  }
  const { Agent } = await import("@cursor/sdk");
  return id ? Agent.resume(id, options) : Agent.create(options);
}

/** Finished turns a session keeps. ZLI stores every message itself, so a long chat need not be held twice. */
const MAX_TRANSCRIPT_TURNS = 20;

export class GrokBuildClient {
  private readonly listeners = new Set<(event: CursorProviderEvent) => void>();
  private readonly turns: CursorTranscriptTurn[] = [];
  private agent: AgentHandle | undefined;
  private sessionId: string | undefined;
  private permission: CursorPermissionMode;
  /** The model a turn that names none runs on, looked up once per chat. */
  private fallbackModel: string | undefined;
  private active: { id: string; run?: Run; cancelled: boolean } | undefined;
  private closed = false;

  constructor(
    private readonly options: Options,
    private readonly open: Connect = connect,
  ) {
    this.permission = options.permissionMode ?? "supervised";
    this.sessionId = options.resumeSessionId?.slice(SDK_SESSION_PREFIX.length);
  }

  subscribe(listener: (event: CursorProviderEvent) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  transcript() {
    return this.turns;
  }

  private emit(event: CursorProviderEvent) {
    // A listener can start the next message, or a server for it.
    withoutNetworkLimit(() => {
      for (const listener of this.listeners) listener(event);
    });
  }

  async sendTurn(input: { text: string; model?: string; permissionMode?: CursorPermissionMode }) {
    if (this.closed || this.active) throw new Error("This Grok Build chat is closed or busy.");
    if (input.permissionMode && input.permissionMode !== this.permission) {
      this.agent?.close();
      this.agent = undefined;
      this.permission = input.permissionMode;
    }
    const turn = { id: randomUUID(), cancelled: false };
    this.active = turn;
    this.emit({ type: "turn.started", providerTurnId: turn.id });
    const execute = () => this.execute(turn, input.text, input.model?.trim() || undefined);
    void (this.permission === "read-only" ? onlyCursorNetwork(execute) : execute());
    return { providerTurnId: turn.id };
  }

  private async execute(turn: { id: string; run?: Run; cancelled: boolean }, prompt: string, model?: string) {
    const providerTurnId = turn.id;
    let text = "";
    let status = "completed";
    let failure: string | undefined;
    const tasks = new Map<string, CursorToolUpdate>();
    try {
      // A turn that ends before sendTurn has returned is marked as running afterwards, and never ends.
      await new Promise((resolve) => setImmediate(resolve));
      // The SDK runs commands without asking, and outside its sandbox when Cursor's server marks them approved.
      if (this.permission === "supervised") {
        throw new Error("Grok Build can't ask before it runs commands. Choose Read only or Full access.");
      }
      const account = !this.agent || !model ? await grokBuildAccount(this.options.dir, this.options.apiKey) : undefined;
      if (account) model ||= this.fallbackModel ??= await defaultModel(account.apiKey);
      if (turn.cancelled) return;
      if (!this.agent) {
        if (!account || !model) throw new Error("Not signed in to Grok Build. Sign in under Settings > Providers.");
        const readOnly = this.permission === "read-only";
        const agent = await this.open(
          {
            apiKey: account.apiKey,
            local: {
              cwd: this.options.cwd,
              sandboxOptions: sandboxOptions(this.permission),
              ...(this.permission !== "full-access"
                ? {
                    onToolApproval: async () => ({ kind: "rejected" as const, reason: "This action needs approval." }),
                  }
                : {}),
            },
            ...(readOnly ? { tools: ["read", "grep", "glob", "ls"] } : { mcpServers: this.options.mcpServers }),
            model: { id: model },
          },
          this.sessionId,
        );
        if (turn.cancelled) {
          agent.close();
          return;
        }
        this.agent = agent;
        this.sessionId = agent.agentId;
        this.emit({ type: "session.identified", sessionId: SDK_SESSION_PREFIX + agent.agentId });
      }
      if (!model) throw new Error("Not signed in to Grok Build. Sign in under Settings > Providers.");
      // Given with each message, not when the chat is created: a chat created with a tree can never leave it, and a
      // finished plan goes on to edit files.
      const run = await this.agent.send(prompt, { model: { id: model }, ...this.readOnlyLimits() });
      turn.run = run;
      if (turn.cancelled) {
        await run.cancel();
        return;
      }
      for await (const event of run.stream()) {
        if (turn.cancelled) break;
        if (event.type === "assistant") {
          for (const block of event.message.content) {
            if (block.type !== "text") continue;
            text += block.text;
            this.emit({ type: "assistant.delta", providerTurnId, text: block.text });
          }
        } else if (event.type === "tool_call") {
          const tool: CursorToolUpdate = {
            callId: event.call_id,
            name: event.name,
            status: event.status === "error" ? "failed" : event.status,
            ...(event.args && typeof event.args === "object" ? { input: { ...event.args } } : {}),
          };
          trackTask(tasks, tool);
          this.emit({ type: "tool.updated", providerTurnId, tool });
        }
      }
      const result = await run.wait();
      if (result.status === "error")
        throw new Error(result.error?.message || "Grok Build could not complete the turn.");
      if (result.status === "cancelled") status = "interrupted";
      if (!text && result.result && !turn.cancelled) {
        text = result.result;
        this.emit({ type: "assistant.delta", providerTurnId, text });
      }
    } catch (error) {
      failure = error instanceof Error ? error.message : "Grok Build could not start the turn.";
    } finally {
      this.active = undefined;
      if (!this.closed) {
        if (turn.cancelled) status = "interrupted";
        else if (failure) status = "error";
        if (this.turns.length >= MAX_TRANSCRIPT_TURNS) this.turns.shift();
        this.turns.push({ providerTurnId, text, status });
        for (const task of tasks.values())
          this.emit({ type: "tool.updated", providerTurnId, tool: { ...task, status: "failed" } });
        if (failure && !turn.cancelled) this.emit({ type: "turn.failed", providerTurnId, message: failure });
        else this.emit({ type: "turn.completed", providerTurnId, status });
      }
    }
  }

  private readOnlyLimits() {
    if (this.permission !== "read-only") return {};
    if (!this.options.files) throw new Error("ZLI cannot keep this Grok Build chat read-only, so it did not start.");
    return { local: readOnlyTree(this.options.files, this.options.cwd) };
  }

  async interruptTurn(id?: string) {
    const turn = this.active;
    if (!turn || (id && turn.id !== id) || turn.cancelled) return;
    turn.cancelled = true;
    await turn.run?.cancel();
  }

  async close() {
    this.closed = true;
    try {
      await this.interruptTurn();
    } finally {
      this.agent?.close();
      this.listeners.clear();
    }
  }
}
