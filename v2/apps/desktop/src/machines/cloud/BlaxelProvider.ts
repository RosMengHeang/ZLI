import type { CloudSandboxInfo } from "@zli-v2/contracts";

import {
  answered,
  ApiProvider,
  type ApiProviderOptions,
  createdOf,
  machineName,
  pathOf,
  specsOf,
  webSocketUrl,
} from "./ApiProvider.js";
import type { CloudSshAccess } from "./CloudProvider.js";
import { SANDBOX_RELAY_PORT, startSandboxSsh } from "./sandboxSsh.js";

type Sandbox = {
  metadata?: { name?: string; displayName?: string; url?: string; createdAt?: unknown };
  spec?: { runtime?: { image?: string; memory?: number } };
  status?: string;
  state?: string;
};
type Page = Sandbox[] | { data?: Sandbox[]; meta?: { hasMore?: boolean; nextCursor?: string } };

/** Debian, since the base image is Alpine and Node.js publishes no build for that. */
const IMAGE = "blaxel/ts-app:latest";
const MEMORY_MIB = 4_096;
const PREVIEW = "zli-ssh";
const TOKEN_MS = 3_600_000;

/** Blaxel (https://docs.blaxel.ai). A sandbox is known by its name and wakes on any request to its address. */
export class BlaxelProvider extends ApiProvider {
  readonly #now: () => number;
  /** The workspace each key belongs to, which every other request must name. */
  readonly #workspaces = new Map<string, string>();

  constructor(options: ApiProviderOptions & { now?: () => number } = {}) {
    super("blaxel", "https://api.blaxel.ai/v0", options);
    this.#now = options.now ?? Date.now;
  }

  async listSandboxes(apiKey: string): Promise<CloudSandboxInfo[]> {
    const found: Sandbox[] = [];
    let cursor: string | undefined;
    do {
      const query: string = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
      const page = await this.#ask<Page>(apiKey, "GET", `/sandboxes${query}`);
      found.push(...(Array.isArray(page) ? page : (page.data ?? [])));
      cursor = !Array.isArray(page) && page.meta?.hasMore ? page.meta.nextCursor : undefined;
    } while (cursor);
    return found.filter((item) => item.metadata?.name).map((item) => this.#read(item));
  }

  async getSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    return this.#read(await this.#ask(apiKey, "GET", pathOf("sandboxes", remoteId)));
  }

  async createSandbox(apiKey: string, input: { name?: string; templateId?: string }): Promise<CloudSandboxInfo> {
    const body = {
      metadata: { name: machineName(input.name) },
      spec: { runtime: { image: input.templateId ?? IMAGE, memory: MEMORY_MIB } },
    };
    return this.#read(await this.#ask(apiKey, "POST", "/sandboxes", body));
  }

  async resumeSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    await this.#run(apiKey, await this.#url(apiKey, remoteId), "true");
    return { ...(await this.getSandbox(apiKey, remoteId)), state: "running" };
  }

  async deleteSandbox(apiKey: string, remoteId: string): Promise<void> {
    await this.#ask(apiKey, "DELETE", pathOf("sandboxes", remoteId));
  }

  async issueSshAccess(apiKey: string, remoteId: string, publicKey: string): Promise<CloudSshAccess> {
    const url = await this.#url(apiKey, remoteId);
    const username = await startSandboxSsh((script) => this.#run(apiKey, url, script), { publicKey, relay: true });
    const previews = pathOf("sandboxes", remoteId, "previews");
    const preview = await this.#ask<{ spec?: { url?: string } }>(apiKey, "POST", previews, {
      metadata: { name: PREVIEW },
      spec: { port: SANDBOX_RELAY_PORT, public: false },
    }).catch((error: unknown) => {
      if (!answered(error, 409)) throw error;
      return this.#ask<{ spec?: { url?: string } }>(apiKey, "GET", `${previews}/${PREVIEW}`);
    });
    const expiresAt = new Date(this.#now() + TOKEN_MS).toISOString();
    const token = await this.#ask<{ spec?: { token?: string } }>(apiKey, "POST", `${previews}/${PREVIEW}/tokens`, {
      spec: { expiresAt },
    });
    if (!preview.spec?.url?.startsWith("https://") || !token.spec?.token) throw this.unreadable();
    return {
      host: "127.0.0.1",
      port: 22,
      username,
      tunnel: {
        url: webSocketUrl(preview.spec.url),
        headers: { "X-Blaxel-Preview-Token": token.spec.token },
        via: "websocket",
      },
      expiresAt,
    };
  }

  async #url(apiKey: string, remoteId: string): Promise<string> {
    const { metadata } = await this.#ask<Sandbox>(apiKey, "GET", pathOf("sandboxes", remoteId));
    // The key goes to this address, so it has to be Blaxel's own.
    if (!metadata?.url || !/^https:\/\/[a-z0-9.-]+\.(?:bl\.run|blaxel\.ai)(?:\/|$)/iu.test(metadata.url)) {
      throw this.unreadable();
    }
    return metadata.url.replace(/\/+$/u, "");
  }

  async #run(apiKey: string, url: string, script: string): Promise<string> {
    const encoded = Buffer.from(script).toString("base64");
    const answer = await this.#ask<{ stdout?: string; logs?: string }>(apiKey, "POST", `${url}/process`, {
      command: `sh -c 'eval "$(printf %s ${encoded} | base64 -d)"'`,
      waitForCompletion: true,
      timeout: 60,
    });
    return `${answer.stdout ?? ""}\n${answer.logs ?? ""}`;
  }

  async #ask<T>(apiKey: string, method: string, path: string, body?: unknown): Promise<T> {
    let workspace = this.#workspaces.get(apiKey);
    if (!workspace) {
      const all = await this.call<Array<{ name?: string }>>(apiKey, "GET", "/workspaces");
      workspace = Array.isArray(all) ? all[0]?.name : undefined;
      if (!workspace) throw this.unreadable();
      this.#workspaces.set(apiKey, workspace);
    }
    return this.call<T>(apiKey, method, path, {
      auth: { ...this.auth(apiKey), "X-Blaxel-Workspace": workspace },
      ...(body !== undefined ? { body } : {}),
    });
  }

  #read(item: Sandbox): CloudSandboxInfo {
    const id = item.metadata?.name;
    if (!id) throw this.unreadable();
    return {
      provider: "blaxel",
      remoteId: id,
      name: item.metadata?.displayName?.trim() || id,
      state: stateOf(item),
      ...specsOf({ memMiB: item.spec?.runtime?.memory }),
      ...createdOf(item.metadata?.createdAt),
    };
  }
}

function stateOf({ status, state }: Sandbox): CloudSandboxInfo["state"] {
  switch (status) {
    case "DEPLOYED":
      return state === "STANDBY" ? "paused" : "running";
    case "UPLOADING":
    case "BUILDING":
    case "BUILT":
    case "DEPLOYING":
      return "creating";
    case "DELETING":
    case "TERMINATED":
      return "deleting";
    case "FAILED":
      return "error";
    default:
      return "unknown";
  }
}
