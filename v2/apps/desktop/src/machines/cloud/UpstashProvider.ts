import type { CloudSandboxInfo } from "@zli-v2/contracts";

import {
  answered,
  ApiProvider,
  type ApiProviderOptions,
  createdOf,
  keyName,
  machineName,
  pathOf,
} from "./ApiProvider.js";
import type { CloudSshAccess } from "./CloudProvider.js";

type Box = { id?: string; name?: string | null; status?: string; created_at?: unknown };

/** Upstash Box (https://upstash.com/docs/box). Its SSH gateway takes the box ID as the user name. */
export class UpstashProvider extends ApiProvider {
  constructor(options: ApiProviderOptions = {}) {
    super("upstash", "https://us-east-1.box.upstash.com", options);
  }

  protected override auth(apiKey: string) {
    return { "X-Box-Api-Key": apiKey };
  }

  async listSandboxes(apiKey: string): Promise<CloudSandboxInfo[]> {
    const boxes = await this.call<Box[]>(apiKey, "GET", "/v2/box");
    return (Array.isArray(boxes) ? boxes : []).filter((box) => box.id).map((box) => this.#read(box));
  }

  async getSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    return this.#read(await this.call(apiKey, "GET", pathOf("v2", "box", remoteId)));
  }

  async createSandbox(apiKey: string, input: { name?: string }): Promise<CloudSandboxInfo> {
    return this.#read(await this.call(apiKey, "POST", "/v2/box", { body: { name: machineName(input.name) } }));
  }

  async resumeSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    await this.call(apiKey, "POST", pathOf("v2", "box", remoteId, "resume"));
    return this.getSandbox(apiKey, remoteId);
  }

  async pauseSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    await this.call(apiKey, "POST", pathOf("v2", "box", remoteId, "pause"));
    return { ...(await this.getSandbox(apiKey, remoteId)), state: "paused" };
  }

  async deleteSandbox(apiKey: string, remoteId: string): Promise<void> {
    await this.call(apiKey, "DELETE", pathOf("v2", "box", remoteId));
  }

  async issueSshAccess(apiKey: string, remoteId: string, publicKey: string): Promise<CloudSshAccess> {
    const name = keyName(publicKey).replace(/[^A-Za-z0-9 ._@-]/gu, "-");
    await this.call(apiKey, "POST", "/v2/box/settings/ssh-keys", { body: { name, public_key: publicKey } }).catch(
      (error: unknown) => {
        if (!answered(error, 409)) throw error;
      },
    );
    return { host: new URL(this.apiUrl).hostname, port: 22, username: remoteId };
  }

  #read(box: Box): CloudSandboxInfo {
    if (!box.id) throw this.unreadable();
    return {
      provider: "upstash",
      remoteId: box.id,
      name: box.name?.trim() || box.id,
      state: stateOf(box.status),
      ...createdOf(box.created_at),
    };
  }
}

function stateOf(status: string | undefined): CloudSandboxInfo["state"] {
  switch (status) {
    case "idle":
    case "running":
      return "running";
    case "creating":
    case "paused":
    case "error":
      return status;
    case "deleted":
      return "deleting";
    default:
      return "unknown";
  }
}
