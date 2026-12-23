import type { CloudSandboxInfo } from "@zli-v2/contracts";

import { ApiProvider, type ApiProviderOptions, createdOf, machineName, pathOf, webSocketUrl } from "./ApiProvider.js";
import type { CloudSshAccess } from "./CloudProvider.js";
import { SANDBOX_SSHD_PORT, startSandboxSsh } from "./sandboxSsh.js";

type Sprite = { name?: string; status?: string; created_at?: unknown };
type Page = { sprites?: Sprite[]; has_more?: boolean; next_continuation_token?: string | null };

const API_VERSION = "2026-12-01";
/** The version that documents the TCP proxy. */
const PROXY_VERSION = "2026-01-09";

/** Sprites by Fly.io (https://docs.fly.io/sprites). A sprite is known by its name. */
export class SpritesProvider extends ApiProvider {
  constructor(options: ApiProviderOptions = {}) {
    super("sprites", "https://api.sprites.dev", options);
  }

  protected override auth(apiKey: string, version = API_VERSION) {
    return { Authorization: `Bearer ${apiKey}`, "Sprites-Api-Version": version };
  }

  async listSandboxes(apiKey: string): Promise<CloudSandboxInfo[]> {
    const found: Sprite[] = [];
    let next = "";
    do {
      const query = next ? `&continuation_token=${encodeURIComponent(next)}` : "";
      const page = await this.call<Page>(apiKey, "GET", `/v1/sprites?max_results=500${query}`);
      found.push(...(page.sprites ?? []));
      next = page.has_more ? (page.next_continuation_token ?? "") : "";
    } while (next);
    return found.filter((item) => item.name).map((item) => this.#read(item));
  }

  async getSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    return this.#read(await this.call(apiKey, "GET", pathOf("v1", "sprites", remoteId)));
  }

  async createSandbox(apiKey: string, input: { name?: string }): Promise<CloudSandboxInfo> {
    return this.#read(await this.call(apiKey, "POST", "/v1/sprites", { body: { name: machineName(input.name) } }));
  }

  async resumeSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    await this.call(apiKey, "POST", pathOf("v1", "sprites", remoteId, "start"), { raw: true });
    return this.getSandbox(apiKey, remoteId);
  }

  async pauseSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    await this.call(apiKey, "POST", pathOf("v1", "sprites", remoteId, "suspend"), { raw: true });
    return { ...(await this.getSandbox(apiKey, remoteId)), state: "paused" };
  }

  async deleteSandbox(apiKey: string, remoteId: string): Promise<void> {
    await this.call(apiKey, "DELETE", pathOf("v1", "sprites", remoteId));
  }

  async issueSshAccess(apiKey: string, remoteId: string, publicKey: string): Promise<CloudSshAccess> {
    const path = pathOf("v1", "sprites", remoteId);
    const run = async (script: string) => {
      const body = { argv: ["/bin/sh", "-c", script], timeout_ms: 60_000 };
      return eventText(await this.call<string>(apiKey, "POST", `${path}/exec`, { body, raw: true }));
    };
    const username = await startSandboxSsh(run, { publicKey, relay: false });
    return {
      host: "127.0.0.1",
      port: 22,
      username,
      tunnel: {
        url: `${webSocketUrl(this.apiUrl)}${path}/proxy`,
        headers: this.auth(apiKey, PROXY_VERSION),
        via: "websocket",
        hello: JSON.stringify({ host: "localhost", port: SANDBOX_SSHD_PORT }),
      },
    };
  }

  #read(item: Sprite): CloudSandboxInfo {
    if (!item.name) throw this.unreadable();
    return {
      provider: "sprites",
      remoteId: item.name,
      name: item.name,
      state: stateOf(item.status),
      ...createdOf(item.created_at),
    };
  }
}

/** Every text in the event stream, one per line, both as it is and decoded, since output may come as base64. */
function eventText(stream: string): string {
  const texts: string[] = [];
  const collect = (value: unknown): void => {
    if (typeof value === "string") texts.push(value, Buffer.from(value, "base64").toString("utf8"));
    else if (value && typeof value === "object") Object.values(value).forEach(collect);
  };
  for (const line of stream.split("\n")) {
    try {
      collect(JSON.parse(line));
    } catch {
      texts.push(line);
    }
  }
  return texts.join("\n");
}

/** A warm or cold sprite sleeps; warm only means that it wakes faster. */
function stateOf(status: string | undefined): CloudSandboxInfo["state"] {
  switch (status) {
    case "running":
      return "running";
    case "warm":
    case "cold":
    case "suspended":
      return "paused";
    case "deleting":
    case "error":
      return status;
    default:
      return "unknown";
  }
}
