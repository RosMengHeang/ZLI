import { type ChildProcess, spawn } from "node:child_process";
import { readFile, rm } from "node:fs/promises";

import type { BrowserToolConfig, ToolHostEndpoint } from "./browserTool.js";

const START_TIMEOUT_MS = 15_000;
const CHAT_WAIT_MS = 2_000;
const MAX_RESTARTS = 5;

type Spawn = (command: string, args: readonly string[], env: NodeJS.ProcessEnv) => ChildProcess;

/** Starts the shared tool host on the first compatible chat, not on desktop startup. */
export class ToolHostProcess {
  #endpoint: Promise<ToolHostEndpoint | undefined> | undefined;
  #child: ChildProcess | undefined;
  #stopped = false;
  #restarts = 0;
  readonly #spawn: Spawn;

  constructor(
    private readonly config: Pick<BrowserToolConfig, "command" | "controlFile"> & { toolHostScript: string },
    private readonly endpointFile: string,
    options: { spawn?: Spawn; log?: (message: string, detail?: Record<string, unknown>) => void } = {},
  ) {
    this.#spawn =
      options.spawn ?? ((command, args, env) => spawn(command, [...args], { env, stdio: "ignore", windowsHide: true }));
    this.log = options.log ?? (() => undefined);
  }

  private readonly log: (message: string, detail?: Record<string, unknown>) => void;

  async endpoint(): Promise<ToolHostEndpoint | undefined> {
    if (this.#stopped || this.#restarts > MAX_RESTARTS) return undefined;
    // Concurrent launches must wait for the same host instead of each starting three stdio servers.
    this.#endpoint ??= this.start().catch(() => {
      this.#endpoint = undefined;
      this.#restarts += 1;
      this.log("tool host could not start");
      return undefined;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const fallback = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), CHAT_WAIT_MS);
    });
    try {
      return await Promise.race([this.#endpoint, fallback]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async start(): Promise<ToolHostEndpoint | undefined> {
    await rm(this.endpointFile, { force: true });
    if (this.#stopped) return undefined;
    const child = this.#spawn(
      this.config.command,
      [this.config.toolHostScript, "--endpoint-file", this.endpointFile, "--parent-pid", String(process.pid)],
      { ...process.env, ELECTRON_RUN_AS_NODE: "1", ZLI_BROWSER_CONTROL_FILE: this.config.controlFile },
    );
    this.#child = child;
    const exited = (code: number | null) => {
      if (this.#child !== child) return;
      this.#endpoint = undefined;
      this.#child = undefined;
      if (this.#stopped) return;
      this.log("tool host exited", { code });
      this.#restarts += 1;
    };
    child.once("close", exited);
    child.once("error", () => {
      if (child.pid === undefined) exited(null);
    });
    const endpoint = await this.waitForEndpoint(child);
    if (this.#child !== child) return undefined;
    if (!endpoint) {
      exited(child.exitCode);
      child.kill();
    }
    return endpoint;
  }

  stop(): void {
    this.#stopped = true;
    this.#endpoint = undefined;
    this.#child?.kill();
    this.#child = undefined;
  }

  private async waitForEndpoint(child: ChildProcess): Promise<ToolHostEndpoint | undefined> {
    const until = Date.now() + START_TIMEOUT_MS;
    while (Date.now() < until && this.#child === child && child.exitCode === null) {
      try {
        const parsed = JSON.parse(await readFile(this.endpointFile, "utf8")) as {
          pid?: unknown;
          port?: unknown;
          token?: unknown;
        };
        if (parsed.pid === child.pid && typeof parsed.port === "number" && typeof parsed.token === "string") {
          return { url: `http://127.0.0.1:${parsed.port}`, token: parsed.token };
        }
      } catch {
        // Not written yet.
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    this.log("tool host did not start");
    return undefined;
  }
}
