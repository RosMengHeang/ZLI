import type { CloudMachineState, CloudProviderUsage, CloudSandboxInfo } from "@zli-v2/contracts";

import { type CloudProviderClient, CloudProviderError, type CloudSshAccess, type FetchLike } from "./CloudProvider.js";
import { jsonRequest } from "./jsonRequest.js";

const DEFAULT_EXE_API_URL = "https://exe.dev";
/** Takes the sandbox in the user name, which exe.dev documents as the form that works from everywhere. */
const SSH_GATEWAY = "vm.exe.xyz";
/** Its `new` command may run for nine minutes. */
const CREATE_TIMEOUT_MS = 10 * 60_000;

type ExeVm = { vm_name?: string; status?: string; created_at?: string };

/** exe.dev's HTTPS API (https://exe.dev/docs/https-api): each request is one line of its command line. */
export class ExeProvider implements CloudProviderClient {
  readonly provider = "exe" as const;
  readonly apiUrl: string;
  readonly #fetch: FetchLike;

  constructor(options: { apiUrl?: string; fetch?: FetchLike } = {}) {
    this.apiUrl = (options.apiUrl || DEFAULT_EXE_API_URL).replace(/\/+$/u, "");
    this.#fetch = options.fetch ?? (globalThis.fetch as unknown as FetchLike);
  }

  validateKeyFormat(apiKey: string): void {
    if (!/^exe[01]\.\S+$/u.test(apiKey.trim())) {
      throw new CloudProviderError(
        "exe",
        "unauthorized",
        "exe.dev API keys start with exe1. or exe0. The command above prints one.",
      );
    }
  }

  async getUsage(apiKey: string): Promise<CloudProviderUsage> {
    return { machines: (await this.listSandboxes(apiKey)).length };
  }

  async listSandboxes(apiKey: string): Promise<CloudSandboxInfo[]> {
    const data = await this.#run<{ vms?: ExeVm[] | null }>(apiKey, "ls --json");
    return (data.vms ?? []).flatMap((vm) => (vm.vm_name ? [mapVm(vm.vm_name, vm)] : []));
  }

  async getSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    const found = (await this.listSandboxes(apiKey)).find((box) => box.remoteId === remoteId);
    if (!found) throw new CloudProviderError("exe", "not_found", "exe.dev has no sandbox with this name.", 404);
    return found;
  }

  async createSandbox(apiKey: string, input: { name?: string }): Promise<CloudSandboxInfo> {
    const created = await this.#run<ExeVm>(
      apiKey,
      `new --json${input.name ? ` --name=${vmName(input.name.toLowerCase())}` : ""}`,
      CREATE_TIMEOUT_MS,
    );
    if (!created.vm_name) {
      throw new CloudProviderError("exe", "invalid_response", "exe.dev did not return the new sandbox's name.");
    }
    return mapVm(created.vm_name, { ...created, status: "starting" });
  }

  async resumeSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    await this.#run(apiKey, `resume --json ${vmName(remoteId)}`);
    return this.getSandbox(apiKey, remoteId);
  }

  async pauseSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    await this.#run(apiKey, `pause --json ${vmName(remoteId)}`);
    return { ...(await this.getSandbox(apiKey, remoteId)), state: "paused" };
  }

  async deleteSandbox(apiKey: string, remoteId: string): Promise<void> {
    const name = vmName(remoteId);
    const result = await this.#run<{ deleted?: string[]; not_found?: string[]; errors?: Record<string, string> }>(
      apiKey,
      `rm --json ${name}`,
    );
    if (result.deleted?.includes(name) || result.not_found?.includes(name)) return;
    throw new CloudProviderError(
      "exe",
      "delete_failed",
      result.errors?.[name] ?? "exe.dev did not delete the sandbox.",
    );
  }

  async issueSshAccess(apiKey: string, remoteId: string, publicKey: string): Promise<CloudSshAccess> {
    const username = `vm+${vmName(remoteId)}`;
    if (publicKey.includes("'")) throw new Error("ZLI's public key is not one exe.dev can take.");
    try {
      await this.#run(apiKey, `ssh-key add --json '${publicKey}'`);
    } catch (error) {
      const added = error instanceof CloudProviderError && /already|duplicate|exists/iu.test(error.message);
      if (!added) throw error;
    }
    return { host: SSH_GATEWAY, port: 22, username };
  }

  #run<T>(apiKey: string, command: string, timeoutMs?: number): Promise<T> {
    return jsonRequest<T>({
      fetch: this.#fetch,
      provider: "exe",
      apiKey,
      method: "POST",
      url: `${this.apiUrl}/exec`,
      body: command,
      ...(timeoutMs ? { timeoutMs } : {}),
    });
  }
}

/** The name goes into a command line, so nothing but a plain host name label is let through. */
function vmName(name: string): string {
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(name)) {
    throw new CloudProviderError(
      "exe",
      "invalid_name",
      "exe.dev names use lowercase letters, numbers, and dashes, such as my-sandbox.",
    );
  }
  return name;
}

function mapVm(name: string, vm: ExeVm): CloudSandboxInfo {
  return {
    provider: "exe",
    remoteId: name,
    name,
    state: normalizeState(vm.status),
    ...(vm.created_at ? { createdAt: vm.created_at } : {}),
  };
}

function normalizeState(value: string | undefined): CloudMachineState {
  switch (value) {
    case "running":
    case "paused":
    case "stopped":
      return value;
    case "starting":
    case "creating":
    case "resuming":
      return "creating";
    case "error":
    case "failed":
      return "error";
    default:
      return "unknown";
  }
}
