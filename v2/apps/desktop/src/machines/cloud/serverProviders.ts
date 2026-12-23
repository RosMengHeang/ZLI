import { randomBytes } from "node:crypto";

import type { CloudProviderId, CloudSandboxInfo } from "@zli-v2/contracts";

import { ApiProvider, type ApiProviderOptions, createdOf, keyName, machineName, specsOf } from "./ApiProvider.js";
import { CloudProviderError, type CloudSshAccess } from "./CloudProvider.js";

type NewServer = { name?: string; publicKey?: string };
type SavedKey = { id: string | number; publicKey: string };

/** Marks the servers ZLI made, the only ones it offers to delete. */
const TAG = "zli";
/** A bound on paging, so an API that repeats a page cannot hold ZLI up. */
const MAX_PAGES = 50;

/** Rented servers: root on a public address, signed in to with the key they were made with. */
abstract class ServerProvider extends ApiProvider {
  async issueSshAccess(apiKey: string, remoteId: string): Promise<CloudSshAccess> {
    const { sshHost } = await this.getSandbox(apiKey, remoteId);
    if (!sshHost) {
      throw new CloudProviderError(this.provider, "no_address", `This ${this.name} server has no public IPv4 address.`);
    }
    return { host: sshHost, port: 22, username: "root" };
  }

  /** ZLI's key in the account, added when it is not there yet. */
  protected async keyId(
    publicKey: string | undefined,
    list: () => Promise<SavedKey[]>,
    add: (name: string, publicKey: string) => Promise<string | number | undefined>,
  ): Promise<string | number> {
    if (!publicKey) throw new Error("ZLI's SSH key is missing.");
    const body = publicKey.split(" ")[1];
    const saved = (await list()).find((key) => key.publicKey.split(" ")[1] === body);
    const id = saved?.id ?? (await add(keyName(publicKey), publicKey));
    if (id === undefined) throw this.unreadable();
    return id;
  }

  /** Reads page after page until `read` names no next one. */
  protected async pages<T>(read: (cursor: string | undefined) => Promise<{ items: T[]; next?: string }>): Promise<T[]> {
    const found: T[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const { items, next } = await read(cursor);
      found.push(...items);
      if (!next) break;
      cursor = next;
    }
    return found;
  }
}

function server(
  provider: CloudProviderId,
  raw: { id: string | number; name: string | undefined; ip: string | null | undefined; ours: boolean },
): Pick<CloudSandboxInfo, "provider" | "remoteId" | "name" | "sshHost" | "keep"> {
  const id = String(raw.id);
  return {
    provider,
    remoteId: id,
    name: raw.name?.trim() || id,
    ...(raw.ip && raw.ip !== "0.0.0.0" ? { sshHost: raw.ip } : {}),
    ...(raw.ours ? {} : { keep: true }),
  };
}

type HetznerServer = {
  id?: number;
  name?: string;
  status?: string;
  created?: string;
  labels?: Record<string, string>;
  public_net?: { ipv4?: { ip?: string } | null };
  server_type?: { cores?: number; memory?: number; disk?: number };
};
type HetznerType = {
  name?: string;
  architecture?: string;
  cores?: number;
  memory?: number;
  deprecated?: boolean | null;
  deprecation?: unknown;
  prices?: Array<{ location?: string; price_hourly?: { gross?: string } }>;
};
type HetznerPage = { meta?: { pagination?: { next_page?: number | null } } };

/** Hetzner Cloud (https://docs.hetzner.cloud). */
export class HetznerProvider extends ServerProvider {
  constructor(options: ApiProviderOptions = {}) {
    super("hetzner", "https://api.hetzner.cloud/v1", options);
  }

  async listSandboxes(apiKey: string): Promise<CloudSandboxInfo[]> {
    const found = await this.#all<HetznerServer, "servers">(apiKey, "servers");
    return found.map((item) => this.#read(item));
  }

  async getSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    return this.#read((await this.call<{ server?: HetznerServer }>(apiKey, "GET", this.#path(remoteId))).server);
  }

  async createSandbox(apiKey: string, input: NewServer): Promise<CloudSandboxInfo> {
    const key = await this.keyId(
      input.publicKey,
      async () =>
        (await this.#all<{ id: number; public_key: string }, "ssh_keys">(apiKey, "ssh_keys")).map((item) => ({
          id: item.id,
          publicKey: item.public_key,
        })),
      async (name, public_key) =>
        (await this.call<{ ssh_key?: { id?: number } }>(apiKey, "POST", "/ssh_keys", { body: { name, public_key } }))
          .ssh_key?.id,
    );
    const name = machineName(input.name);
    const choices = cheapest(await this.#all<HetznerType, "server_types">(apiKey, "server_types"));
    let soldOut: unknown = this.unreadable();
    for (const choice of choices.slice(0, 5)) {
      try {
        const body = { ...choice, name, image: "ubuntu-24.04", ssh_keys: [key], labels: { [TAG]: "true" } };
        return this.#read((await this.call<{ server?: HetznerServer }>(apiKey, "POST", "/servers", { body })).server);
      } catch (error) {
        // A size can be sold out in one place and there in the next.
        if (!(error instanceof CloudProviderError && /unavailable|unsupported|placement/iu.test(error.code)))
          throw error;
        soldOut = error;
      }
    }
    throw soldOut;
  }

  async resumeSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    await this.call(apiKey, "POST", `${this.#path(remoteId)}/actions/poweron`);
    return this.getSandbox(apiKey, remoteId);
  }

  async deleteSandbox(apiKey: string, remoteId: string): Promise<void> {
    await this.call(apiKey, "DELETE", this.#path(remoteId));
  }

  #path(remoteId: string): string {
    return `/servers/${encodeURIComponent(remoteId)}`;
  }

  #all<T, K extends string>(apiKey: string, kind: K): Promise<T[]> {
    return this.pages<T>(async (cursor) => {
      const page = await this.call<HetznerPage & { [key in K]?: T[] }>(
        apiKey,
        "GET",
        `/${kind}?per_page=50&page=${cursor ?? 1}`,
      );
      const next = page.meta?.pagination?.next_page;
      return { items: page[kind] ?? [], ...(next ? { next: String(next) } : {}) };
    });
  }

  #read(item: HetznerServer | undefined): CloudSandboxInfo {
    if (!item?.id) throw this.unreadable();
    const { cores, memory = 0, disk = 0 } = item.server_type ?? {};
    return {
      ...server("hetzner", {
        id: item.id,
        name: item.name,
        ip: item.public_net?.ipv4?.ip,
        ours: item.labels?.[TAG] !== undefined,
      }),
      state: stateOf(item.status),
      ...specsOf({ vcpus: cores, memMiB: memory * 1024, diskMiB: disk * 1024 }),
      ...createdOf(item.created),
    };
  }
}

/** The lowest-priced sizes with room for ZLI, an agent, and a project, each with the place that price is for. */
function cheapest(types: readonly HetznerType[]): Array<{ server_type: string; location: string }> {
  return types
    .filter((type) => type.architecture === "x86" && !type.deprecated && !type.deprecation)
    .filter((type) => (type.cores ?? 0) >= 2 && (type.memory ?? 0) >= 4)
    .flatMap(({ name, prices }) =>
      (prices ?? []).flatMap(({ location, price_hourly: price }) =>
        name && location && price?.gross ? [{ server_type: name, location, price: Number(price.gross) }] : [],
      ),
    )
    .sort((a, b) => a.price - b.price)
    .map(({ server_type, location }) => ({ server_type, location }));
}

type Droplet = {
  id?: number;
  name?: string;
  status?: string;
  created_at?: string;
  tags?: string[];
  vcpus?: number;
  memory?: number;
  disk?: number;
  networks?: { v4?: Array<{ ip_address?: string; type?: string }> };
};
type DigitalOceanPage = { links?: { pages?: { next?: string } } };

/** DigitalOcean Droplets (https://docs.digitalocean.com/reference/api). */
export class DigitalOceanProvider extends ServerProvider {
  constructor(options: ApiProviderOptions = {}) {
    super("digitalocean", "https://api.digitalocean.com/v2", options);
  }

  async listSandboxes(apiKey: string): Promise<CloudSandboxInfo[]> {
    const found = await this.#all<DigitalOceanPage & { droplets?: Droplet[] }, Droplet>(
      apiKey,
      "/droplets",
      (page) => page.droplets,
    );
    return found.map((item) => this.#read(item));
  }

  async getSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    return this.#read((await this.call<{ droplet?: Droplet }>(apiKey, "GET", this.#path(remoteId))).droplet);
  }

  async createSandbox(apiKey: string, input: NewServer): Promise<CloudSandboxInfo> {
    type Key = { id: number; public_key: string };
    const key = await this.keyId(
      input.publicKey,
      async () =>
        (
          await this.#all<DigitalOceanPage & { ssh_keys?: Key[] }, Key>(
            apiKey,
            "/account/keys",
            (page) => page.ssh_keys,
          )
        ).map((item) => ({ id: item.id, publicKey: item.public_key })),
      async (name, public_key) =>
        (await this.call<{ ssh_key?: Key }>(apiKey, "POST", "/account/keys", { body: { name, public_key } })).ssh_key
          ?.id,
    );
    const body = {
      name: machineName(input.name),
      region: "nyc3",
      size: "s-2vcpu-4gb",
      image: "ubuntu-24-04-x64",
      ssh_keys: [key],
      tags: [TAG],
    };
    return this.#read((await this.call<{ droplet?: Droplet }>(apiKey, "POST", "/droplets", { body })).droplet);
  }

  async resumeSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    await this.call(apiKey, "POST", `${this.#path(remoteId)}/actions`, { body: { type: "power_on" } });
    return this.getSandbox(apiKey, remoteId);
  }

  async deleteSandbox(apiKey: string, remoteId: string): Promise<void> {
    await this.call(apiKey, "DELETE", this.#path(remoteId));
  }

  #path(remoteId: string): string {
    return `/droplets/${encodeURIComponent(remoteId)}`;
  }

  #all<P extends DigitalOceanPage, T>(apiKey: string, path: string, items: (page: P) => T[] | undefined): Promise<T[]> {
    return this.pages<T>(async (cursor) => {
      const number = Number(cursor ?? 1);
      const page = await this.call<P>(apiKey, "GET", `${path}?per_page=200&page=${number}`);
      return { items: items(page) ?? [], ...(page.links?.pages?.next ? { next: String(number + 1) } : {}) };
    });
  }

  #read(item: Droplet | undefined): CloudSandboxInfo {
    if (!item?.id) throw this.unreadable();
    return {
      ...server("digitalocean", {
        id: item.id,
        name: item.name,
        ip: item.networks?.v4?.find((address) => address.type === "public")?.ip_address,
        ours: item.tags?.includes(TAG) ?? false,
      }),
      state: stateOf(item.status),
      ...specsOf({ vcpus: item.vcpus, memMiB: item.memory, diskMiB: (item.disk ?? 0) * 1024 }),
      ...createdOf(item.created_at),
    };
  }
}

type VultrInstance = {
  id?: string;
  label?: string;
  hostname?: string;
  main_ip?: string;
  status?: string;
  power_status?: string;
  vcpu_count?: number;
  ram?: number;
  disk?: number;
  date_created?: string;
  tags?: string[];
};
type VultrPage = { meta?: { links?: { next?: string } } };

/** Vultr Cloud Compute (https://docs.vultr.com). */
export class VultrProvider extends ServerProvider {
  constructor(options: ApiProviderOptions = {}) {
    super("vultr", "https://api.vultr.com/v2", options);
  }

  async listSandboxes(apiKey: string): Promise<CloudSandboxInfo[]> {
    const found = await this.#all<VultrPage & { instances?: VultrInstance[] }, VultrInstance>(
      apiKey,
      "/instances",
      (page) => page.instances,
    );
    return found.map((item) => this.#read(item));
  }

  async getSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    return this.#read((await this.call<{ instance?: VultrInstance }>(apiKey, "GET", this.#path(remoteId))).instance);
  }

  async createSandbox(apiKey: string, input: NewServer): Promise<CloudSandboxInfo> {
    type Key = { id: string; ssh_key: string };
    const key = await this.keyId(
      input.publicKey,
      async () =>
        (await this.#all<VultrPage & { ssh_keys?: Key[] }, Key>(apiKey, "/ssh-keys", (page) => page.ssh_keys)).map(
          (item) => ({ id: item.id, publicKey: item.ssh_key }),
        ),
      async (name, ssh_key) =>
        (await this.call<{ ssh_key?: Key }>(apiKey, "POST", "/ssh-keys", { body: { name, ssh_key } })).ssh_key?.id,
    );
    const name = machineName(input.name);
    const body = {
      region: "ewr",
      plan: "vc2-2c-4gb",
      // Ubuntu 24.04 LTS x64
      os_id: 2284,
      label: name,
      hostname: name,
      sshkey_id: [key],
      tags: [TAG],
    };
    return this.#read((await this.call<{ instance?: VultrInstance }>(apiKey, "POST", "/instances", { body })).instance);
  }

  async resumeSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    await this.call(apiKey, "POST", `${this.#path(remoteId)}/start`);
    return this.getSandbox(apiKey, remoteId);
  }

  async deleteSandbox(apiKey: string, remoteId: string): Promise<void> {
    await this.call(apiKey, "DELETE", this.#path(remoteId));
  }

  #path(remoteId: string): string {
    return `/instances/${encodeURIComponent(remoteId)}`;
  }

  #all<P extends VultrPage, T>(apiKey: string, path: string, items: (page: P) => T[] | undefined): Promise<T[]> {
    return this.pages<T>(async (cursor) => {
      const query = cursor ? `&cursor=${encodeURIComponent(cursor)}` : "";
      const page = await this.call<P>(apiKey, "GET", `${path}?per_page=500${query}`);
      const next = page.meta?.links?.next;
      return { items: items(page) ?? [], ...(next ? { next } : {}) };
    });
  }

  #read(item: VultrInstance | undefined): CloudSandboxInfo {
    if (!item?.id) throw this.unreadable();
    return {
      ...server("vultr", {
        id: item.id,
        name: item.label || item.hostname,
        ip: item.main_ip,
        ours: item.tags?.includes(TAG) ?? false,
      }),
      state: stateOf(item.status === "active" ? item.power_status : item.status),
      ...specsOf({ vcpus: item.vcpu_count, memMiB: item.ram, diskMiB: (item.disk ?? 0) * 1024 }),
      ...createdOf(item.date_created),
    };
  }
}

type LinodeInstance = {
  id?: number;
  label?: string;
  status?: string;
  created?: string;
  ipv4?: string[];
  tags?: string[];
  specs?: { vcpus?: number; memory?: number; disk?: number };
};

/** Linode by Akamai (https://techdocs.akamai.com/linode-api). It takes the key itself with each new server. */
export class LinodeProvider extends ServerProvider {
  constructor(options: ApiProviderOptions = {}) {
    super("linode", "https://api.linode.com/v4", options);
  }

  async listSandboxes(apiKey: string): Promise<CloudSandboxInfo[]> {
    const found = await this.pages<LinodeInstance>(async (cursor) => {
      const number = Number(cursor ?? 1);
      const page = await this.call<{ data?: LinodeInstance[]; pages?: number }>(
        apiKey,
        "GET",
        `/linode/instances?page_size=500&page=${number}`,
      );
      return { items: page.data ?? [], ...(number < (page.pages ?? 1) ? { next: String(number + 1) } : {}) };
    });
    return found.map((item) => this.#read(item));
  }

  async getSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    return this.#read(await this.call(apiKey, "GET", this.#path(remoteId)));
  }

  async createSandbox(apiKey: string, input: NewServer): Promise<CloudSandboxInfo> {
    if (!input.publicKey) throw new Error("ZLI's SSH key is missing.");
    const body = {
      type: "g6-standard-2",
      region: "us-east",
      image: "linode/ubuntu24.04",
      label: machineName(input.name),
      authorized_keys: [input.publicKey.split(" ").slice(0, 2).join(" ")],
      // Linode insists on a password. Nobody needs it: ZLI signs in with its key, and Linode can set a new one.
      root_pass: `${randomBytes(32).toString("base64url")}aA1!`,
      tags: [TAG],
    };
    return this.#read(await this.call(apiKey, "POST", "/linode/instances", { body }));
  }

  async resumeSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    await this.call(apiKey, "POST", `${this.#path(remoteId)}/boot`);
    return this.getSandbox(apiKey, remoteId);
  }

  async deleteSandbox(apiKey: string, remoteId: string): Promise<void> {
    await this.call(apiKey, "DELETE", this.#path(remoteId));
  }

  #path(remoteId: string): string {
    return `/linode/instances/${encodeURIComponent(remoteId)}`;
  }

  #read(item: LinodeInstance): CloudSandboxInfo {
    if (!item.id) throw this.unreadable();
    return {
      ...server("linode", {
        id: item.id,
        name: item.label,
        ip: item.ipv4?.[0],
        ours: item.tags?.includes(TAG) ?? false,
      }),
      state: stateOf(item.status),
      ...specsOf({ vcpus: item.specs?.vcpus, memMiB: item.specs?.memory, diskMiB: item.specs?.disk }),
      ...createdOf(item.created && `${item.created}Z`),
    };
  }
}

/** All four describe a server with one word, and none uses a word another one means differently. */
function stateOf(status: string | undefined): CloudSandboxInfo["state"] {
  switch (status) {
    case "running":
    case "active":
      return "running";
    case "off":
    case "offline":
    case "stopped":
      return "stopped";
    case "new":
    case "pending":
    case "resizing":
    case "initializing":
    case "starting":
    case "stopping":
    case "booting":
    case "provisioning":
    case "rebooting":
    case "shutting_down":
    case "migrating":
    case "rebuilding":
    case "restoring":
    case "cloning":
      return "creating";
    case "deleting":
      return "deleting";
    default:
      return "unknown";
  }
}
