import type { CloudSandboxInfo } from "@zli-v2/contracts";

import { ApiProvider, type ApiProviderOptions, createdOf, pathOf, specsOf } from "./ApiProvider.js";
import {
  AWAKE_SECONDS,
  CLOUD_REQUEST_TIMEOUT_MS,
  CloudProviderError,
  type CloudSshAccess,
  type CreateSandboxInput,
  withSubdomains,
} from "./CloudProvider.js";
import { SANDBOX_RELAY_PORT, startSandboxSsh } from "./sandboxSsh.js";

type Sandbox = {
  sandboxID?: string;
  templateID?: string;
  alias?: string;
  state?: string;
  startedAt?: unknown;
  cpuCount?: number;
  memoryMB?: number;
  diskSizeMB?: number;
  metadata?: Record<string, string> | null;
};
type Session = Sandbox & { domain?: string | null; envdAccessToken?: string; trafficAccessToken?: string };

/** E2B counts from the moment it is set, not from the last use, and every account may set an hour. */
const LIFETIME_SECONDS = 3_600;
const COPY_TIMEOUT_MS = 5 * 60_000;
const ENVD_PORT = 49_983;
const DOMAIN = /^[a-z0-9.-]{1,200}$/iu;

/** E2B (https://docs.e2b.dev). Commands go to the agent E2B runs in every sandbox. */
export class E2bProvider extends ApiProvider {
  constructor(options: ApiProviderOptions = {}) {
    super("e2b", "https://api.e2b.app", options);
  }

  protected override auth(apiKey: string) {
    return { "X-API-Key": apiKey };
  }

  async listSandboxes(apiKey: string): Promise<CloudSandboxInfo[]> {
    const found: Sandbox[] = [];
    let next: string | undefined;
    do {
      const query: string = next ? `&nextToken=${encodeURIComponent(next)}` : "";
      next = undefined;
      const page = await this.call<Sandbox[]>(apiKey, "GET", `/v2/sandboxes?state=running,paused&limit=100${query}`, {
        onHeaders: (headers) => {
          next = headers?.get("x-next-token") || undefined;
        },
      });
      if (Array.isArray(page)) found.push(...page);
    } while (next);
    return found.filter((item) => item.sandboxID).map((item) => this.#read(item));
  }

  async getSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    return this.#read(await this.call(apiKey, "GET", pathOf("sandboxes", remoteId)));
  }

  async createSandbox(apiKey: string, input: CreateSandboxInput): Promise<CloudSandboxInfo> {
    const body = {
      templateID: input.copyId ?? input.templateId ?? "base",
      timeout: LIFETIME_SECONDS,
      autoPause: true,
      secure: true,
      network: { allowPublicTraffic: false },
      ...(input.name ? { metadata: { name: input.name } } : {}),
    };
    const created = this.#read(await this.call(apiKey, "POST", "/sandboxes", { body }));
    return { ...created, state: "running", ...(input.name ? { name: input.name } : {}) };
  }

  async resumeSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    await this.#connect(apiKey, remoteId);
    return this.getSandbox(apiKey, remoteId);
  }

  async pauseSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    await this.call(apiKey, "POST", pathOf("sandboxes", remoteId, "pause"), { body: {} });
    return { ...(await this.getSandbox(apiKey, remoteId)), state: "paused" };
  }

  async deleteSandbox(apiKey: string, remoteId: string): Promise<void> {
    await this.call(apiKey, "DELETE", pathOf("sandboxes", remoteId));
  }

  /** Without its memory, so a new sandbox starts with no program or token of the old one still running. */
  async saveCopy(apiKey: string, remoteId: string, name: string): Promise<string> {
    const body = { name, memory: false };
    const saved = await this.call<{ snapshotID?: string }>(apiKey, "POST", pathOf("sandboxes", remoteId, "snapshots"), {
      body,
      timeoutMs: COPY_TIMEOUT_MS,
    });
    if (!saved.snapshotID) throw this.unreadable();
    return saved.snapshotID;
  }

  async deleteCopy(apiKey: string, copyId: string): Promise<void> {
    // A snapshot is a template with a tag after it, and only the template can be deleted.
    await this.call(apiKey, "DELETE", pathOf("templates", copyId.replace(/:[^:/]*$/u, "")));
  }

  async keepAwake(apiKey: string, remoteId: string): Promise<void> {
    await this.call(apiKey, "POST", pathOf("sandboxes", remoteId, "timeout"), { body: { timeout: AWAKE_SECONDS } });
  }

  async setWebsites(apiKey: string, remoteId: string, domains: readonly string[] | undefined): Promise<void> {
    // E2B replaces the whole policy, and an empty one is open.
    const body = domains ? { allowOut: withSubdomains(domains), denyOut: ["0.0.0.0/0"] } : {};
    await this.call(apiKey, "PUT", pathOf("sandboxes", remoteId, "network"), { body });
  }

  async issueSshAccess(apiKey: string, remoteId: string, publicKey: string): Promise<CloudSshAccess> {
    const session = await this.#connect(apiKey, remoteId);
    const domain = session.domain || "e2b.app";
    if (!DOMAIN.test(domain)) throw this.unreadable();
    const host = (port: number) => `${port}-${encodeURIComponent(remoteId)}.${domain}`;
    const username = await startSandboxSsh(
      (script) => this.#run(`https://${host(ENVD_PORT)}`, session.envdAccessToken, script),
      { publicKey, relay: true },
    );
    const token = session.trafficAccessToken;
    return {
      host: "127.0.0.1",
      port: 22,
      username,
      tunnel: {
        url: `wss://${host(SANDBOX_RELAY_PORT)}`,
        headers: token ? { "e2b-traffic-access-token": token } : {},
        via: "websocket",
      },
    };
  }

  /** Wakes the sandbox when it is paused, gives it another hour, and returns the tokens for reaching it. */
  #connect(apiKey: string, remoteId: string): Promise<Session> {
    return this.call(apiKey, "POST", pathOf("sandboxes", remoteId, "connect"), { body: { timeout: LIFETIME_SECONDS } });
  }

  /** One command through E2B's process API, which streams framed JSON. */
  async #run(url: string, token: string | undefined, script: string): Promise<string> {
    const request = Buffer.from(JSON.stringify({ process: { cmd: "/bin/sh", args: ["-c", script] }, stdin: false }));
    const head = Buffer.alloc(5);
    head.writeUInt32BE(request.length, 1);
    try {
      const response = await this.fetch(`${url}/process.Process/Start`, {
        method: "POST",
        headers: {
          "Content-Type": "application/connect+json",
          "Connect-Protocol-Version": "1",
          Authorization: `Basic ${Buffer.from("user:").toString("base64")}`,
          ...(token ? { "X-Access-Token": token } : {}),
        },
        body: Buffer.concat([head, request]),
        signal: AbortSignal.timeout(CLOUD_REQUEST_TIMEOUT_MS),
      });
      if (!response.ok || !response.arrayBuffer) throw new Error(`HTTP ${response.status}`);
      return framedOutput(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new CloudProviderError("e2b", "exec_failed", `E2B could not run ZLI's setup in the sandbox (${reason}).`);
    }
  }

  #read(item: Sandbox): CloudSandboxInfo {
    if (!item.sandboxID) throw this.unreadable();
    return {
      provider: "e2b",
      remoteId: item.sandboxID,
      name: item.metadata?.name?.trim() || item.alias || item.sandboxID,
      state: item.state === "running" || item.state === "paused" ? item.state : "unknown",
      ...(item.templateID ? { templateId: item.templateID } : {}),
      ...specsOf({ vcpus: item.cpuCount, memMiB: item.memoryMB, diskMiB: item.diskSizeMB }),
      ...createdOf(item.startedAt),
    };
  }
}

/** The command's output: frames of one flag byte, a length, and JSON with the bytes in base64. */
function framedOutput(stream: Buffer): string {
  const output: Buffer[] = [];
  for (let at = 0; at + 5 <= stream.length; ) {
    const end = at + 5 + stream.readUInt32BE(at + 1);
    const frame = JSON.parse(stream.subarray(at + 5, end).toString("utf8")) as {
      event?: { data?: { stdout?: string } };
      error?: { message?: string };
    };
    if (frame.error) throw new Error(frame.error.message ?? "the command did not run");
    if (frame.event?.data?.stdout) output.push(Buffer.from(frame.event.data.stdout, "base64"));
    at = end;
  }
  return Buffer.concat(output).toString("utf8");
}
