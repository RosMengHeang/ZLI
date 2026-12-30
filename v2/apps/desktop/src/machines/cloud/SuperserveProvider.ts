import type { CloudSandboxInfo } from "@zli-v2/contracts";

import {
  ApiProvider,
  type ApiProviderOptions,
  answered,
  createdOf,
  machineName,
  pathOf,
  specsOf,
} from "./ApiProvider.js";
import { AWAKE_SECONDS, type CloudSshAccess, withSubdomains } from "./CloudProvider.js";
import { SANDBOX_RELAY_PORT, startSandboxSsh } from "./sandboxSsh.js";

type Sandbox = {
  id?: string;
  name?: string | null;
  status?: string;
  vcpu_count?: number;
  memory_mib?: number;
  disk_mib?: number;
  created_at?: unknown;
};
type PortToken = { token?: string; header?: string };

const IDLE_SECONDS = 1_800;
const TOKEN_SECONDS = 3_600;
const SANDBOX_DOMAIN = "sandbox.superserve.ai";

/** Superserve (https://docs.superserve.ai). A private preview port carries SSH. */
export class SuperserveProvider extends ApiProvider {
  readonly #now: () => number;

  constructor(options: ApiProviderOptions & { now?: () => number } = {}) {
    super("superserve", "https://api.superserve.ai", options);
    this.#now = options.now ?? Date.now;
  }

  protected override auth(apiKey: string) {
    return { "X-API-Key": apiKey };
  }

  async listSandboxes(apiKey: string): Promise<CloudSandboxInfo[]> {
    const found = await this.call<Sandbox[]>(apiKey, "GET", "/sandboxes");
    return (Array.isArray(found) ? found : []).filter((item) => item.id).map((item) => this.#read(item));
  }

  async getSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    return this.#read(await this.call(apiKey, "GET", pathOf("sandboxes", remoteId)));
  }

  async createSandbox(apiKey: string, input: { name?: string }): Promise<CloudSandboxInfo> {
    const body = { name: machineName(input.name), idle_timeout_seconds: IDLE_SECONDS, preview_access: "private" };
    return this.#read(await this.call(apiKey, "POST", "/sandboxes", { body }));
  }

  async resumeSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    await this.call(apiKey, "POST", pathOf("sandboxes", remoteId, "resume"));
    return this.getSandbox(apiKey, remoteId);
  }

  async pauseSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    await this.call(apiKey, "POST", pathOf("sandboxes", remoteId, "pause"));
    return { ...(await this.getSandbox(apiKey, remoteId)), state: "paused" };
  }

  async deleteSandbox(apiKey: string, remoteId: string): Promise<void> {
    await this.call(apiKey, "DELETE", pathOf("sandboxes", remoteId));
  }

  async keepAwake(apiKey: string, remoteId: string): Promise<void> {
    await this.call(apiKey, "PATCH", pathOf("sandboxes", remoteId), { body: { idle_timeout_seconds: AWAKE_SECONDS } });
  }

  async letSleep(apiKey: string, remoteId: string): Promise<void> {
    await this.call(apiKey, "PATCH", pathOf("sandboxes", remoteId), { body: { idle_timeout_seconds: IDLE_SECONDS } });
  }

  async setWebsites(apiKey: string, remoteId: string, domains: readonly string[] | undefined): Promise<void> {
    // Without its two DNS servers, no name resolves once traffic is limited.
    const allowed = domains ? [...withSubdomains(domains), "1.1.1.1/32", "8.8.8.8/32"] : [];
    const network = { allow_out: allowed, deny_out: domains ? ["0.0.0.0/0"] : [] };
    await this.call(apiKey, "PATCH", pathOf("sandboxes", remoteId), { body: { network } });
  }

  async issueSshAccess(apiKey: string, remoteId: string, publicKey: string): Promise<CloudSshAccess> {
    const path = pathOf("sandboxes", remoteId);
    const { access_token: token } = await this.call<{ access_token?: string }>(apiKey, "POST", `${path}/activate`);
    if (!token) throw this.unreadable();
    const id = encodeURIComponent(remoteId);
    const run = async (script: string) => {
      const answer = await this.call<{ stdout?: string }>(apiKey, "POST", `https://boxd-${id}.${SANDBOX_DOMAIN}/exec`, {
        auth: { "X-Access-Token": token },
        body: { command: "/bin/sh", args: ["-c", script], timeout_s: 60 },
      });
      return answer.stdout ?? "";
    };
    const username = await startSandboxSsh(run, { publicKey, relay: true });
    const headers = await this.#portHeaders(apiKey, path);
    return {
      host: "127.0.0.1",
      port: 22,
      username,
      tunnel: { url: `wss://${SANDBOX_RELAY_PORT}-${id}.${SANDBOX_DOMAIN}`, headers, via: "websocket" },
      expiresAt: new Date(this.#now() + TOKEN_SECONDS * 1000).toISOString(),
    };
  }

  /** The token for the relay's port. Superserve's oldest sandboxes refuse it, since their ports need none. */
  async #portHeaders(apiKey: string, path: string): Promise<Record<string, string>> {
    try {
      await this.call(apiKey, "POST", `${path}/preview-ports`, {
        body: { port: SANDBOX_RELAY_PORT, access: "private" },
      });
    } catch (error) {
      if (!answered(error, 400, 409, 422) || !/legacy/iu.test(String(error))) throw error;
      return {};
    }
    const { token, header } = await this.call<PortToken>(
      apiKey,
      "POST",
      `${path}/preview-ports/${SANDBOX_RELAY_PORT}/token`,
      { body: { expires_in_seconds: TOKEN_SECONDS } },
    );
    if (!token) throw this.unreadable();
    return { [header || "X-Superserve-Preview-Token"]: token };
  }

  #read(item: Sandbox): CloudSandboxInfo {
    if (!item.id) throw this.unreadable();
    return {
      provider: "superserve",
      remoteId: item.id,
      name: item.name?.trim() || item.id,
      state: stateOf(item.status),
      ...specsOf({ vcpus: item.vcpu_count, memMiB: item.memory_mib, diskMiB: item.disk_mib }),
      ...createdOf(item.created_at),
    };
  }
}

function stateOf(status: string | undefined): CloudSandboxInfo["state"] {
  switch (status) {
    case "active":
      return "running";
    case "paused":
      return "paused";
    case "pausing":
    case "resuming":
    case "migrating":
      return "creating";
    case "failed":
      return "error";
    default:
      return "unknown";
  }
}
