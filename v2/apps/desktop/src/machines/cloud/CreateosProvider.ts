import type { CloudSandboxInfo } from "@zli-v2/contracts";

import { ApiProvider, type ApiProviderOptions, createdOf, machineName, pathOf, specsOf } from "./ApiProvider.js";
import { type CloudSshAccess, withSubdomains } from "./CloudProvider.js";

type Sandbox = {
  id?: string;
  name?: string | null;
  status?: string;
  vcpu?: number;
  mem_mib?: number;
  disk_mib?: number;
  created_at?: unknown;
};
type Answer<T> = { data?: T };
type Page = Answer<{ data?: Sandbox[]; pagination?: { total?: number } }>;
type Shape = { id?: string; vcpu?: number; mem_mib?: number };

const PAGE = 500;
const IDLE_SECONDS = 1_800;

/** CreateOS sandboxes (https://createos.sh/docs/Sandbox). Its tunnel carries plain bytes to any port inside. */
export class CreateosProvider extends ApiProvider {
  constructor(options: ApiProviderOptions = {}) {
    super("createos", "https://api.sb.createos.sh", options);
  }

  protected override auth(apiKey: string) {
    return { "X-Api-Key": apiKey };
  }

  async listSandboxes(apiKey: string): Promise<CloudSandboxInfo[]> {
    const found: Sandbox[] = [];
    for (;;) {
      const { data } = await this.call<Page>(apiKey, "GET", `/v1/sandboxes?limit=${PAGE}&offset=${found.length}`);
      const page = data?.data ?? [];
      found.push(...page);
      if (page.length === 0 || found.length >= (data?.pagination?.total ?? 0)) break;
    }
    return found.filter((item) => item.id && item.status !== "destroyed").map((item) => this.#read(item));
  }

  async getSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    return this.#read((await this.call<Answer<Sandbox>>(apiKey, "GET", pathOf("v1", "sandboxes", remoteId))).data);
  }

  async createSandbox(apiKey: string, input: { name?: string; templateId?: string }): Promise<CloudSandboxInfo> {
    const [shapes, images] = await Promise.all([
      this.call<Answer<{ data?: Shape[] }>>(apiKey, "GET", "/v1/shapes"),
      this.call<Answer<{ default?: string }>>(apiKey, "GET", "/v1/rootfs"),
    ]);
    const shape = (shapes.data?.data ?? [])
      .filter((item) => item.id && (item.vcpu ?? 0) >= 2 && (item.mem_mib ?? 0) >= 4_096)
      .sort((a, b) => (a.mem_mib ?? 0) - (b.mem_mib ?? 0) || (a.vcpu ?? 0) - (b.vcpu ?? 0))[0];
    if (!shape) throw this.unreadable();
    const body = {
      shape: shape.id,
      rootfs: input.templateId ?? images.data?.default ?? "devbox:1",
      name: machineName(input.name),
      auto_pause_after_seconds: IDLE_SECONDS,
    };
    return this.#read((await this.call<Answer<Sandbox>>(apiKey, "POST", "/v1/sandboxes", { body })).data);
  }

  async resumeSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    await this.call(apiKey, "POST", pathOf("v1", "sandboxes", remoteId, "resume"));
    return this.getSandbox(apiKey, remoteId);
  }

  async pauseSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    await this.call(apiKey, "POST", pathOf("v1", "sandboxes", remoteId, "pause"));
    return { ...(await this.getSandbox(apiKey, remoteId)), state: "paused" };
  }

  async deleteSandbox(apiKey: string, remoteId: string): Promise<void> {
    await this.call(apiKey, "DELETE", pathOf("v1", "sandboxes", remoteId));
  }

  async setWebsites(apiKey: string, remoteId: string, domains: readonly string[] | undefined): Promise<void> {
    const body = { egress: withSubdomains(domains ?? []) };
    await this.call(apiKey, "PUT", `${pathOf("v1", "sandboxes", remoteId)}/egress`, { body });
  }

  async issueSshAccess(apiKey: string, remoteId: string, publicKey: string): Promise<CloudSshAccess> {
    const path = pathOf("v1", "sandboxes", remoteId);
    await this.call(apiKey, "POST", `${path}/ssh-pubkeys`, { body: { keys: [publicKey] } });
    return {
      host: "127.0.0.1",
      port: 22,
      username: "root",
      tunnel: { url: `${this.apiUrl}${path}/tunnel/22`, headers: this.auth(apiKey), via: "upgrade" },
    };
  }

  #read(item: Sandbox | undefined): CloudSandboxInfo {
    if (!item?.id) throw this.unreadable();
    return {
      provider: "createos",
      remoteId: item.id,
      name: item.name?.trim() || item.id,
      state: stateOf(item.status),
      ...specsOf({ vcpus: item.vcpu, memMiB: item.mem_mib, diskMiB: item.disk_mib }),
      ...createdOf(item.created_at),
    };
  }
}

function stateOf(status: string | undefined): CloudSandboxInfo["state"] {
  switch (status) {
    case "running":
    case "paused":
      return status;
    case "creating":
    case "pausing":
    case "resuming":
    case "forking":
      return "creating";
    case "destroying":
    case "destroyed":
      return "deleting";
    case "error":
    case "failed":
      return "error";
    default:
      return "unknown";
  }
}
