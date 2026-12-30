import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { RemoteMachineConfig } from "@zli-v2/contracts";
import { describe, expect, it, vi } from "vitest";

import type { KeychainCodec } from "../../security/secretsKey.js";
import { MachineStore } from "../MachineStore.js";
import { MachineSwitcher } from "../MachineSwitcher.js";
import type { RemoteMachine } from "../RemoteMachine.js";
import { knownHostsOption, sshArgs } from "../sshCommand.js";
import { ZliSsh } from "../zliSsh.js";
import { BoatProvider } from "./BoatProvider.js";
import { CloudMachineManager } from "./CloudMachineManager.js";
import type { FetchLike } from "./CloudProvider.js";
import { CloudSecretStore } from "./CloudSecretStore.js";
import { DaytonaProvider } from "./DaytonaProvider.js";
import { ExeProvider } from "./ExeProvider.js";
import { FreestyleProvider } from "./FreestyleProvider.js";
import { InstaboxProvider } from "./InstaboxProvider.js";
import { cloudProviders } from "./providers.js";
import { redactCloudSecrets, safeKeyHint } from "./redact.js";

const TEST_PUBKEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq7c4f0dQ2cYh3l3mWb7yJ3k9Q1t6s8u0v2w4x6y8z0 zli@test";

function memoryKeychain(available = true, weak = false): KeychainCodec {
  return {
    available: async () => available,
    weak: () => weak,
    encrypt: async (plain) => Buffer.from(`sealed:${plain}`, "utf8"),
    decrypt: async (buf) => {
      const text = buf.toString("utf8");
      if (!text.startsWith("sealed:")) throw new Error("bad cipher");
      return text.slice("sealed:".length);
    },
  };
}

/** Real ZliSsh backed by a temp folder with a pre-seeded keypair so tests never shell out to ssh-keygen. */
async function seededZliSsh(dir: string): Promise<ZliSsh> {
  const ssh = new ZliSsh(dir, {
    spawner: (() => {
      throw new Error("unexpected spawn");
    }) as never,
    env: {},
  });
  await ssh.writeConfig([]);
  await writeFile(ssh.keyPath, "PRIVATE KEY PLACEHOLDER\n", "utf8");
  await writeFile(`${ssh.keyPath}.pub`, `${TEST_PUBKEY}\n`, "utf8");
  return ssh;
}

function makeFakeRemote(
  initialConfig: RemoteMachineConfig,
  onConnect: (config: RemoteMachineConfig) => void,
): RemoteMachine {
  let currentConfig = initialConfig;
  let link: "idle" | "connected" | "failed" = "idle";
  let problem: { code: "other"; message: string } | undefined;
  let runtime: "unknown" | "running" = "unknown";
  const listeners = new Set<() => void>();
  const remote = {
    kind: "ssh",
    get config() {
      return currentConfig;
    },
    managed: false,
    waking: () => undefined,
    wakeFailed: (message: string) => {
      link = "failed";
      problem = { code: "other", message };
    },
    start: async () => {
      runtime = "running";
    },
    updateConfig(next: RemoteMachineConfig) {
      currentConfig = next;
      for (const listener of listeners) listener();
    },
    summary: () => ({
      machineId: currentConfig.machineId,
      kind: "ssh" as const,
      label: currentConfig.label,
      host: currentConfig.host,
      ...(currentConfig.cloud ? { cloud: currentConfig.cloud } : {}),
      link,
      runtime,
      ...(problem ? { problem } : {}),
    }),
    connect: async () => {
      onConnect(currentConfig);
      problem = undefined;
      link = "connected";
      runtime = "running";
      for (const listener of listeners) listener();
    },
    onChange: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    subscribe: () => () => undefined,
    subscribeTerminal: () => () => undefined,
    viewable: () => link === "connected",
    disconnect: () => {
      link = "idle";
      for (const listener of listeners) listener();
    },
    dispose: () => {
      listeners.clear();
    },
  };
  return remote as unknown as RemoteMachine;
}

const unexpectedFetch: FetchLike = async (input) => {
  throw new Error(`unexpected request to ${String(input)}`);
};

const reply = (body: unknown, status = 200) => ({
  ok: status < 400,
  status,
  text: async () => JSON.stringify(body),
});

/** A manager and switcher around one provider's fake API, wired together as in the desktop app. */
async function sandboxFixture(fetch: FetchLike, boatFetch: FetchLike = unexpectedFetch) {
  const dir = await mkdtemp(join(tmpdir(), "zli-sandbox-"));
  const secrets = new CloudSecretStore(join(dir, "cloud-keys.json"), memoryKeychain(true));
  await secrets.setKey("instabox", "ibk_test_key_1");
  await secrets.setKey("boat", "boat_test_key_1");
  await secrets.setKey("daytona", "dtn_test_key_1");
  await secrets.setKey("freestyle", "fs-test-key-1");
  await secrets.setKey("exe", "exe1.TESTKEY1");
  await secrets.setKey("morph", "morph-test-key-1");
  await secrets.setKey("agent37", "sk_live_test_key_1");
  await secrets.setKey("hetzner", "hetzner-test-key-1");
  const zliSsh = await seededZliSsh(dir);
  const confirm = vi.fn(async (_request: { title: string }) => true);
  const connected: string[] = [];
  let managerRef: CloudMachineManager | undefined;
  const switcher = new MachineSwitcher({
    store: new MachineStore(join(dir, "machines.json")),
    makeRemote: (config) => makeFakeRemote(config, (c) => connected.push(c.machineId)),
    machinesChanged: (list) => zliSsh.writeConfig(list),
    beforeConnect: (config, renew) => managerRef?.ensureSshReady(config, { renew }) ?? Promise.resolve(undefined),
    confirm,
    reloadWindow: () => undefined,
    hideLocalViews: () => undefined,
    send: () => undefined,
    localPlatform: "windows",
  });
  let clock = Date.now();
  const hostKeys = {
    isKnown: vi.fn(async () => false),
    scan: vi.fn(async (host: string) => ({
      host,
      hostName: "ssh.app.daytona.io",
      port: 22,
      keys: [{ type: "ssh-ed25519", fingerprint: "SHA256:gateway" }],
    })),
    trust: vi.fn(async () => ({ type: "ssh-ed25519", fingerprint: "SHA256:gateway" })),
    pin: vi.fn(async (_alias: string, _at: { hostName: string; port: number }) => undefined),
  };
  const manager = new CloudMachineManager({
    secrets,
    providers: {
      ...cloudProviders({ fetch: fetch }),
      instabox: new InstaboxProvider({ fetch, pollIntervalMs: 0 }),
      boat: new BoatProvider({ fetch: boatFetch, pollIntervalMs: 0 }),
      daytona: new DaytonaProvider({ fetch, pollIntervalMs: 0 }),
    },
    switcher,
    zliSsh,
    zliKnownHostsPath: join(dir, "ssh", "known_hosts"),
    confirm,
    hostKeys,
    now: () => clock,
    wakePollMs: 0,
  });
  managerRef = manager;
  return {
    dir,
    manager,
    switcher,
    zliSsh,
    confirm,
    connected,
    hostKeys,
    advance: (ms: number) => {
      clock += ms;
    },
    now: () => clock,
    cleanUp: () => rm(dir, { recursive: true, force: true }),
  };
}

describe("redactCloudSecrets", () => {
  it("strips API keys, SSH tokens, auth headers, and query tokens", () => {
    const raw =
      "Failed calling https://box.on.boat.dev?_token=secret123 with X-API-Key: ibk_supersecret1234 and Authorization: Bearer boat_secret9999 and ibssh_tok12345";
    const cleaned = redactCloudSecrets(raw);
    expect(cleaned).not.toContain("ibk_supersecret1234");
    expect(cleaned).not.toContain("boat_secret9999");
    expect(cleaned).not.toContain("ibssh_tok12345");
    expect(cleaned).not.toContain("secret123");
    expect(safeKeyHint("ibk_abcdef123456")).toBe("ibk_••••");
    expect(safeKeyHint("boat_abcdef123456")).toBe("boat_••••");
  });
});

describe("CloudSecretStore", () => {
  it("seals and unlocks keys via the OS keychain and refuses plaintext fallback", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zli-cloud-secrets-"));
    try {
      const path = join(dir, "cloud-keys.json");
      const store = new CloudSecretStore(path, memoryKeychain(true));
      const hint = await store.setKey("instabox", "ibk_testkey123456");
      expect(hint).toBe("ibk_••••");
      expect(store.hasKey("instabox")).toBe(true);
      expect(await store.getKey("instabox")).toBe("ibk_testkey123456");
      const onDisk = await readFile(path, "utf8");
      expect(onDisk).not.toContain("ibk_testkey123456");

      await store.clearKey("instabox");
      expect(store.hasKey("instabox")).toBe(false);

      const weakStore = new CloudSecretStore(path, memoryKeychain(true, true));
      await expect(weakStore.setKey("instabox", "ibk_testkey123456")).rejects.toThrow(/OS keychain/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("InstaboxProvider", () => {
  it("sends X-API-Key header, Idempotency-Key, polls operations, and issues SSH certs with expiry", async () => {
    const calls: Array<{
      url: string;
      method?: string | undefined;
      headers?: Record<string, string> | undefined;
      body?: string | undefined;
    }> = [];
    const fakeFetch: FetchLike = async (input, init) => {
      const url = String(input);
      calls.push({ url, method: init?.method, headers: init?.headers, body: init?.body as string | undefined });
      if (url.endsWith("/v1/usage")) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ machines: 0, plan: "free", limits: { maxMachines: 1 } }),
        };
      }
      const machineId = "m_234567abcdef234567abcdef23";
      if (url.endsWith("/v1/machines") && init?.method === "POST") {
        return {
          ok: true,
          status: 202,
          text: async () => JSON.stringify({ id: "op_123", state: "running", machineId }),
        };
      }
      if (url.includes("/v1/operations/op_123")) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              id: "op_123",
              state: "succeeded",
              machine: {
                id: machineId,
                name: "devbox",
                state: "running",
                vcpus: 4,
                memMiB: 8192,
                persistentDiskGiB: 20,
              },
            }),
        };
      }
      if (url.endsWith(`/v1/machines/${machineId}/connections`)) {
        return {
          ok: true,
          status: 201,
          text: async () =>
            JSON.stringify({
              id: "cn_01hxyz00000000000000000000",
              machineId,
              transport: "ssh",
              host: "ssh.instabox.sh",
              port: 2222,
              username: machineId,
              certificate: "ssh-ed25519-cert-v01@openssh.com AAAACERT",
              expiresAt: "2026-06-01T13:00:00Z",
              hostTrust: {
                type: "ca",
                publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIInstaboxHostCaKey instabox-ca",
                principals: ["ssh.instabox.sh"],
              },
            }),
        };
      }
      return { ok: false, status: 404, text: async () => JSON.stringify({ error: { code: "not_found" } }) };
    };

    const machineId = "m_234567abcdef234567abcdef23";
    const fixedNow = Date.parse("2026-06-01T12:00:00.000Z");
    const provider = new InstaboxProvider({
      apiUrl: "https://api.instabox.test",
      fetch: fakeFetch,
      idempotencyKey: () => "idem-1",
      now: () => fixedNow,
    });
    const usage = await provider.getUsage("ibk_secret_token_999");
    expect(usage).toEqual({ machines: 0, limit: 1, planName: "free" });

    const created = await provider.createSandbox("ibk_secret_token_999", { name: "devbox" });
    expect(created.remoteId).toBe(machineId);
    expect(created.specs).toEqual({ vcpus: 4, memGiB: 8, diskGiB: 20 });

    const ssh = await provider.issueSshAccess("ibk_secret_token_999", machineId, TEST_PUBKEY);
    expect(ssh).toEqual({
      host: "ssh.instabox.sh",
      port: 2222,
      username: machineId,
      certificate: "ssh-ed25519-cert-v01@openssh.com AAAACERT",
      expiresAt: "2026-06-01T13:00:00.000Z",
      knownHostsLine: "@cert-authority [ssh.instabox.sh]:2222 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIInstaboxHostCaKey",
    });

    // Verify API key was sent only in header, never in URL, and Idempotency-Key was sent on POST create
    for (const call of calls) {
      expect(call.url).not.toContain("ibk_secret_token_999");
      expect(call.headers?.["X-API-Key"]).toBe("ibk_secret_token_999");
    }
    const postCreate = calls.find((c) => c.url.endsWith("/v1/machines") && c.method === "POST");
    expect(postCreate?.headers?.["Idempotency-Key"]).toBe("idem-1");
  });

  it("formats port-22 @cert-authority without brackets and rejects invalid hostTrust or missing certificate", async () => {
    const provider = new InstaboxProvider({
      apiUrl: "https://api.instabox.test",
      fetch: async (input) => {
        const url = String(input);
        if (url.includes("/m_port22/connections")) {
          return {
            ok: true,
            status: 201,
            text: async () =>
              JSON.stringify({
                id: "cn_p22",
                machineId: "m_port22",
                transport: "ssh",
                host: "ssh.instabox.sh",
                port: 22,
                username: "m_port22",
                certificate: "ssh-ed25519-cert-v01@openssh.com AAAACERT22",
                expiresAt: "2026-06-01T13:00:00Z",
                hostTrust: {
                  type: "ca",
                  publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICaPort22",
                  principals: ["*.instabox.sh"],
                },
              }),
          };
        }
        if (url.includes("/m_missing_trust/connections")) {
          return {
            ok: true,
            status: 201,
            text: async () =>
              JSON.stringify({
                host: "ssh.instabox.sh",
                port: 2222,
                username: "m_missing_trust",
                certificate: "ssh-ed25519-cert-v01@openssh.com AAAACERT",
              }),
          };
        }
        if (url.includes("/m_bad_principal/connections")) {
          return {
            ok: true,
            status: 201,
            text: async () =>
              JSON.stringify({
                host: "ssh.instabox.sh",
                port: 2222,
                username: "m_bad_principal",
                certificate: "ssh-ed25519-cert-v01@openssh.com AAAACERT",
                hostTrust: {
                  type: "ca",
                  publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICaKey",
                  principals: ["other.example.com"],
                },
              }),
          };
        }
        if (url.includes("/m_bad_ca/connections")) {
          return {
            ok: true,
            status: 201,
            text: async () =>
              JSON.stringify({
                host: "ssh.instabox.sh",
                port: 2222,
                username: "m_bad_ca",
                certificate: "ssh-ed25519-cert-v01@openssh.com AAAACERT",
                hostTrust: {
                  type: "ca",
                  publicKey: "ssh-ed25519 AAAA\n@cert-authority * ssh-ed25519 EVIL",
                  principals: ["ssh.instabox.sh"],
                },
              }),
          };
        }
        return {
          ok: true,
          status: 201,
          text: async () =>
            JSON.stringify({
              host: "ssh.instabox.sh",
              port: 2222,
              username: "m_nocert",
              hostTrust: {
                type: "ca",
                publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICaKey",
                principals: ["ssh.instabox.sh"],
              },
            }),
        };
      },
    });

    const p22 = await provider.issueSshAccess("ibk_valid_key", "m_port22", TEST_PUBKEY);
    expect(p22.knownHostsLine).toBe("@cert-authority ssh.instabox.sh ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICaPort22");

    await expect(provider.issueSshAccess("ibk_valid_key", "m_missing_trust", TEST_PUBKEY)).rejects.toThrow(
      /SSH host CA trust entry/i,
    );
    await expect(provider.issueSshAccess("ibk_valid_key", "m_bad_principal", TEST_PUBKEY)).rejects.toThrow(
      /principals do not match/i,
    );
    await expect(provider.issueSshAccess("ibk_valid_key", "m_bad_ca", TEST_PUBKEY)).rejects.toThrow(
      /malformed SSH CA public key/i,
    );
    await expect(provider.issueSshAccess("ibk_valid_key", "m_nocert", TEST_PUBKEY)).rejects.toThrow(
      /SSH user certificate/i,
    );
  });

  it("maps invalid_key errors cleanly and redacts secrets", async () => {
    const provider = new InstaboxProvider({
      fetch: async () => ({
        ok: false,
        status: 401,
        text: async () => JSON.stringify({ error: { code: "invalid_key", message: "bad key ibk_leak12345" } }),
      }),
    });
    await expect(provider.getUsage("ibk_leak12345")).rejects.toThrow(/InstaBox rejected the API key/);
  });
});

describe("BoatProvider", () => {
  it("lists, creates, stops, and maps trial limit errors", async () => {
    const provider = new BoatProvider({
      apiUrl: "https://boat.test/api/v1",
      fetch: async (input, init) => {
        const url = String(input);
        expect(init?.headers?.Authorization).toBe("Bearer boat_testkey123");
        if (url.endsWith("/sandboxes") && init?.method === "POST") {
          return {
            ok: true,
            status: 201,
            text: async () => JSON.stringify({ ok: true, sandbox: { id: "bx_1", name: "trial-vm", state: "ready" } }),
          };
        }
        if (url.endsWith("/sandboxes/bx_1/stop")) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({ ok: true, sandbox: { id: "bx_1", name: "trial-vm", state: "archived" } }),
          };
        }
        return {
          ok: false,
          status: 429,
          text: async () => JSON.stringify({ ok: false, code: "trial_compute_limit_reached", message: "limit" }),
        };
      },
    });
    const created = await provider.createSandbox("boat_testkey123", { name: "trial-vm" });
    expect(created.remoteId).toBe("bx_1");
    expect(created.state).toBe("running");

    const stopped = await provider.stopSandbox("boat_testkey123", "bx_1");
    expect(stopped.state).toBe("stopped");

    await expect(provider.listSandboxes("boat_testkey123")).rejects.toThrow(/25 hours/);
  });

  it("configures SSH key via POST /sandboxes/{sandboxId}/sshkey, pins hostKey, and maps inbound 403 errors", async () => {
    const seenBodies: string[] = [];
    const provider = new BoatProvider({
      apiUrl: "https://boat.test/api/v1",
      fetch: async (input, init) => {
        const url = String(input);
        if (init?.body) seenBodies.push(String(init.body));
        if (url.includes("/sandboxes/bx_direct/sshkey")) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                ok: true,
                type: "ssh_key.configured",
                success: true,
                machineIp: "203.0.113.10",
                sshUser: "user",
                hostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHostKeyDirect",
              }),
          };
        }
        if (url.includes("/sandboxes/bx_fwd/sshkey")) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                ok: true,
                type: "ssh_key.configured",
                success: true,
                machineIp: null,
                sshEndpoint: "203.0.113.20:22001",
                sshUser: "user",
                hostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHostKeyFwd",
                caller: { address: "198.51.100.7", listed: false },
              }),
          };
        }
        if (url.includes("/sandboxes/bx_badkey/sshkey")) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                ok: true,
                type: "ssh_key.configured",
                success: true,
                machineIp: "203.0.113.30",
                sshUser: "user",
                hostKey: "ssh-ed25519 AAAA\n* ssh-ed25519 EVIL",
              }),
          };
        }
        if (url.includes("/sandboxes/bx_closed/sshkey")) {
          return {
            ok: false,
            status: 403,
            text: async () =>
              JSON.stringify({
                ok: false,
                type: "sandbox.error",
                status: 403,
                code: "inbound_closed",
                message: "Inbound closed",
                error: { code: "inbound_closed", message: "Inbound closed", status: 403 },
              }),
          };
        }
        return {
          ok: false,
          status: 403,
          text: async () =>
            JSON.stringify({
              ok: false,
              type: "sandbox.error",
              status: 403,
              code: "inbound_not_allowed",
              message: "Not allowed",
              error: {
                code: "inbound_not_allowed",
                message: "Not allowed",
                status: 403,
                details: { address: "198.51.100.9" },
              },
            }),
        };
      },
    });

    const direct = await provider.issueSshAccess("boat_key123", "bx_direct", TEST_PUBKEY);
    expect(direct).toEqual({
      host: "203.0.113.10",
      port: 22,
      username: "user",
      knownHostsLine: "203.0.113.10 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHostKeyDirect",
      hostKeyReplaces: true,
    });
    expect(JSON.parse(seenBodies[0] ?? "{}")).toEqual({ key: TEST_PUBKEY });

    const forwarded = await provider.issueSshAccess("boat_key123", "bx_fwd", TEST_PUBKEY);
    expect(forwarded.host).toBe("203.0.113.20");
    expect(forwarded.port).toBe(22001);
    expect(forwarded.knownHostsLine).toBe("[203.0.113.20]:22001 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHostKeyFwd");
    expect(forwarded.callerWarning).toContain("198.51.100.7");

    await expect(provider.issueSshAccess("boat_key123", "bx_badkey", TEST_PUBKEY)).rejects.toThrow(
      /malformed SSH host key/i,
    );
    await expect(provider.issueSshAccess("boat_key123", "bx_closed", TEST_PUBKEY)).rejects.toThrow(
      /blocks inbound SSH/,
    );
    await expect(provider.issueSshAccess("boat_key123", "bx_unlisted", TEST_PUBKEY)).rejects.toThrow(/198\.51\.100\.9/);
  });
});

describe("CloudMachineManager", () => {
  it("keeps per-machine InstaBox certs isolated across two machines, connects on create, and refreshes expired certs on reconnect", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zli-cloud-instabox-"));
    try {
      const store = new MachineStore(join(dir, "machines.json"));
      const secrets = new CloudSecretStore(join(dir, "cloud-keys.json"), memoryKeychain(true));
      const zliSsh = await seededZliSsh(dir);
      const knownHostsPath = join(dir, "ssh", "known_hosts");
      const confirm = vi.fn(async () => true);
      const connectedLog: string[] = [];

      const idOne = "m_234567abcdef234567abcdef23";
      const idTwo = "m_765432fedcba765432fedcba76";
      let clock = Date.parse("2026-06-01T10:00:00.000Z");
      const certRequests: Record<string, number> = { [idOne]: 0, [idTwo]: 0 };

      let managerRef: CloudMachineManager | undefined;
      const switcher = new MachineSwitcher({
        store,
        makeRemote: (config) => makeFakeRemote(config, (c) => connectedLog.push(c.machineId)),
        machinesChanged: (list) => zliSsh.writeConfig(list),
        beforeConnect: (config) => managerRef?.ensureSshReady(config) ?? Promise.resolve(undefined),
        confirm,
        reloadWindow: () => undefined,
        hideLocalViews: () => undefined,
        send: () => undefined,
        localPlatform: "windows",
      });

      const instabox = new InstaboxProvider({
        now: () => clock,
        fetch: async (input, init) => {
          const url = String(input);
          if (url.endsWith("/v1/usage")) {
            return {
              ok: true,
              status: 200,
              text: async () => JSON.stringify({ machines: 0, limits: { maxMachines: 2 } }),
            };
          }
          if (url.endsWith("/v1/machines") && init?.method === "POST") {
            const parsed = JSON.parse(String(init.body ?? "{}")) as { name?: string };
            const id = parsed.name === "box-two" ? idTwo : idOne;
            return {
              ok: true,
              status: 200,
              text: async () => JSON.stringify({ id, name: parsed.name ?? id, state: "running" }),
            };
          }
          if (url.endsWith(`/v1/machines/${idOne}`) || url.endsWith(`/v1/machines/${idTwo}`)) {
            const id = url.endsWith(idTwo) ? idTwo : idOne;
            return {
              ok: true,
              status: 200,
              text: async () => JSON.stringify({ id, name: id, state: "running" }),
            };
          }
          const connMatch = /\/v1\/machines\/(m_[a-z2-7]{26})\/connections$/u.exec(url);
          if (connMatch?.[1]) {
            const id = connMatch[1];
            certRequests[id] = (certRequests[id] ?? 0) + 1;
            return {
              ok: true,
              status: 201,
              text: async () =>
                JSON.stringify({
                  id: `cn_${id}_${certRequests[id]}`,
                  machineId: id,
                  transport: "ssh",
                  host: "ssh.instabox.sh",
                  port: 2222,
                  username: id,
                  certificate: `ssh-ed25519-cert-v01@openssh.com CERT_${id}_V${certRequests[id]}`,
                  expiresAt: new Date(clock + 3600 * 1000).toISOString(),
                  hostTrust: {
                    type: "ca",
                    publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIInstaboxGatewayCaKey",
                    principals: ["ssh.instabox.sh"],
                  },
                }),
            };
          }
          return { ok: true, status: 200, text: async () => JSON.stringify({ machines: [] }) };
        },
      });

      const boat = new BoatProvider({ fetch: async () => ({ ok: true, status: 200, text: async () => "{}" }) });
      const manager = new CloudMachineManager({
        secrets,
        providers: {
          ...cloudProviders({ fetch: unexpectedFetch }),
          instabox,
          boat,
          daytona: new DaytonaProvider({ fetch: unexpectedFetch }),
        },
        switcher,
        zliSsh,
        zliKnownHostsPath: knownHostsPath,
        confirm,
        now: () => clock,
      });
      managerRef = manager;

      await manager.saveKey("instabox", "ibk_valid_key_12345");

      // Missing consent must reject before confirmation or network call
      await expect(
        manager.createAndOpen({ provider: "instabox", name: "box-one", consentConfirmed: false }),
      ).rejects.toThrow(/consent/i);
      expect(confirm).not.toHaveBeenCalled();

      // Declined native confirmation must not provision
      confirm.mockResolvedValueOnce(false);
      await expect(
        manager.createAndOpen({ provider: "instabox", name: "box-one", consentConfirmed: true }),
      ).rejects.toThrow(/cancelled/i);
      expect(switcher.listConfigs()).toHaveLength(0);

      // Create two InstaBox machines and verify both connect directly with separate per-machine certs
      const first = await manager.createAndOpen({ provider: "instabox", name: "box-one", consentConfirmed: true });
      const second = await manager.createAndOpen({ provider: "instabox", name: "box-two", consentConfirmed: true });

      const hostOne = `instabox-${idOne}`;
      const hostTwo = `instabox-${idTwo}`;
      const machineIdOne = `ssh:${hostOne}`;
      const machineIdTwo = `ssh:${hostTwo}`;

      expect(first.connected).toBe(true);
      expect(second.connected).toBe(true);
      expect(connectedLog).toEqual([machineIdOne, machineIdTwo]);
      // Only two native confirms (one per create); no redundant "Connect to ...?" confirm
      expect(confirm).toHaveBeenCalledTimes(3); // 1 declined + 2 creates

      const certOnePath = zliSsh.certificatePath(hostOne);
      const certTwoPath = zliSsh.certificatePath(hostTwo);
      expect(await readFile(certOnePath, "utf8")).toContain(`CERT_${idOne}_V1`);
      expect(await readFile(certTwoPath, "utf8")).toContain(`CERT_${idTwo}_V1`);
      expect(existsSync(`${zliSsh.keyPath}-cert.pub`)).toBe(false);

      // Verify exact known_hosts CA line, SSH config block, and actual ssh CLI args for the InstaBox gateway
      const knownHosts = await readFile(knownHostsPath, "utf8");
      expect(knownHosts.trim()).toBe(
        "@cert-authority [ssh.instabox.sh]:2222 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIInstaboxGatewayCaKey",
      );

      const sshConfig = await readFile(zliSsh.configPath, "utf8");
      expect(sshConfig).toContain(
        [
          `Host ${hostOne}`,
          "  HostName ssh.instabox.sh",
          `  User ${idOne}`,
          "  Port 2222",
          `  IdentityFile "${zliSsh.keyPath.replace(/\\/gu, "/")}"`,
          `  CertificateFile "${certOnePath.replace(/\\/gu, "/")}"`,
          "  IdentitiesOnly yes",
        ].join("\n"),
      );
      expect(sshConfig).toContain(`CertificateFile "${certTwoPath.replace(/\\/gu, "/")}"`);

      const savedOne = switcher.listConfigs().find((entry) => entry.machineId === machineIdOne);
      if (!savedOne) throw new Error("Expected saved InstaBox machine config");
      expect(savedOne.direct).toEqual({ user: idOne, hostName: "ssh.instabox.sh", port: 2222 });
      const args = sshArgs({
        host: savedOne.host,
        knownHosts: knownHostsOption([], knownHostsPath),
        launcher: savedOne.launcher,
        verb: "connect",
        configFile: zliSsh.configFor(savedOne),
      });
      expect(args.slice(0, 2)).toEqual(["-F", zliSsh.configPath]);
      expect(args).toContain("StrictHostKeyChecking=yes");
      expect(args).toContain(`UserKnownHostsFile="${knownHostsPath.replace(/\\/gu, "/")}"`);
      expect(args.slice(-3)).toEqual(["--", hostOne, "~/.zli/bin/zli-remote connect"]);

      // Reconnect while cert is still valid (+10 minutes): no extra /connections call
      clock += 10 * 60_000;
      await switcher.connect(machineIdOne);
      expect(certRequests[idOne]).toBe(1);

      // Advance past 1-hour expiry (+61 minutes): reconnect automatically refreshes ONLY idOne's cert
      clock += 51 * 60_000;
      await switcher.connect(machineIdOne);
      expect(certRequests[idOne]).toBe(2);
      expect(certRequests[idTwo]).toBe(1);
      expect(await readFile(certOnePath, "utf8")).toContain(`CERT_${idOne}_V2`);
      expect(await readFile(certTwoPath, "utf8")).toContain(`CERT_${idTwo}_V1`);

      // Background auto-reconnect hook (RemoteMachine.#openTransport -> refreshSshBeforeReconnect) also refreshes
      clock += 61 * 60_000;
      await manager.refreshSshBeforeReconnect(machineIdOne);
      expect(certRequests[idOne]).toBe(3);
      expect(await readFile(certOnePath, "utf8")).toContain(`CERT_${idOne}_V3`);

      // Secrets never leak into machines.json
      const savedMachines = await readFile(join(dir, "machines.json"), "utf8");
      expect(savedMachines).not.toContain("ibk_valid_key_12345");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("asks once before it opens a Boat sandbox for the first time, pins hostKey, and connects", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zli-cloud-boat-"));
    try {
      const store = new MachineStore(join(dir, "machines.json"));
      const secrets = new CloudSecretStore(join(dir, "cloud-keys.json"), memoryKeychain(true));
      const zliSsh = await seededZliSsh(dir);
      const knownHostsPath = join(dir, "ssh", "known_hosts");
      const confirm = vi.fn(async () => true);
      const connectedLog: string[] = [];
      let sshKeyPostCount = 0;

      const switcher = new MachineSwitcher({
        store,
        makeRemote: (config) => makeFakeRemote(config, (c) => connectedLog.push(c.machineId)),
        machinesChanged: (list) => zliSsh.writeConfig(list),
        confirm,
        reloadWindow: () => undefined,
        hideLocalViews: () => undefined,
        send: () => undefined,
        localPlatform: "windows",
      });

      const boat = new BoatProvider({
        apiUrl: "https://boat.test/api/v1",
        fetch: async (input, init) => {
          const url = String(input);
          if (url.endsWith("/sandboxes") && init?.method === "GET") {
            return {
              ok: true,
              status: 200,
              text: async () =>
                JSON.stringify({
                  sandboxes: [{ id: "bx_exist01", name: "existing-vm", state: "ready" }],
                }),
            };
          }
          if (url.endsWith("/sandboxes/bx_exist01")) {
            return reply({ sandbox: { id: "bx_exist01", name: "existing-vm", state: "ready" } });
          }
          if (url.includes("/sandboxes/bx_exist01/sshkey")) {
            sshKeyPostCount += 1;
            return {
              ok: true,
              status: 200,
              text: async () =>
                JSON.stringify({
                  ok: true,
                  type: "ssh_key.configured",
                  success: true,
                  machineIp: "203.0.113.55",
                  sshUser: "user",
                  hostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBoatHostKey55",
                }),
            };
          }
          return { ok: true, status: 200, text: async () => JSON.stringify({}) };
        },
      });
      const instabox = new InstaboxProvider({ fetch: async () => ({ ok: true, status: 200, text: async () => "{}" }) });
      const manager = new CloudMachineManager({
        secrets,
        providers: {
          ...cloudProviders({ fetch: unexpectedFetch }),
          instabox,
          boat,
          daytona: new DaytonaProvider({ fetch: unexpectedFetch }),
        },
        switcher,
        zliSsh,
        zliKnownHostsPath: knownHostsPath,
        confirm,
      });

      await manager.saveKey("boat", "boat_secret_key_999");

      // Saying no prevents POST /sandboxes/{id}/sshkey
      confirm.mockResolvedValueOnce(false);
      await expect(
        manager.resumeAndOpen({ provider: "boat", remoteId: "bx_exist01", label: "existing-vm" }),
      ).rejects.toThrow(/was cancelled/i);
      expect(sshKeyPostCount).toBe(0);
      expect(confirm).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Open existing-vm in ZLI?",
        }),
      );

      // Approving calls /sshkey, pins hostKey, and connects
      const opened = await manager.resumeAndOpen({ provider: "boat", remoteId: "bx_exist01", label: "existing-vm" });
      expect(sshKeyPostCount).toBe(1);
      expect(opened.connected).toBe(true);
      expect(connectedLog).toEqual(["ssh:boat-bx_exist01"]);

      const pinned = await readFile(knownHostsPath, "utf8");
      expect(pinned).toContain("203.0.113.55 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBoatHostKey55");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("sandboxes that go to sleep", () => {
  const id = "m_234567abcdef234567abcdef23";
  const machineId = `ssh:instabox-${id}`;

  /** InstaBox with one sandbox whose state the test sets; resuming answers 409 first while it is suspending. */
  function instabox(box: { state: string; resumes: number; certificates: number; conflicts: number }): FetchLike {
    return async (input, init) => {
      const url = String(input);
      if (url.endsWith("/resume")) {
        if (box.conflicts > 0) {
          box.conflicts -= 1;
          return reply({ error: { code: "operation_conflict", message: "busy" } }, 409);
        }
        box.resumes += 1;
        box.state = "running";
        return reply({ id: "op_1", state: "succeeded", machineId: id });
      }
      if (url.endsWith("/connections")) {
        if (box.state !== "running") return reply({ error: { code: "machine_not_running", message: "asleep" } }, 409);
        box.certificates += 1;
        return reply({
          host: "ssh.instabox.sh",
          port: 2222,
          username: id,
          certificate: `ssh-ed25519-cert-v01@openssh.com CERT_${box.certificates}`,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          hostTrust: {
            type: "ca",
            publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICa",
            principals: ["ssh.instabox.sh"],
          },
        });
      }
      expect(init?.method).toBe("GET");
      return reply({ id, name: "calm-meadow", state: box.state });
    };
  }

  it("wakes a sandbox that paused itself although ZLI saved it as running", async () => {
    const box = { state: "running", resumes: 0, certificates: 0, conflicts: 0 };
    const f = await sandboxFixture(instabox(box));
    try {
      await f.manager.resumeAndOpen({ provider: "instabox", remoteId: id });
      expect(f.confirm).toHaveBeenCalledTimes(1);
      expect(f.switcher.listConfigs()[0]?.cloud?.state).toBe("running");

      f.switcher.disconnect(machineId);
      f.advance(5 * 60_000);
      box.state = "suspended";
      box.conflicts = 1;
      await f.switcher.connect(machineId);
      expect(box.resumes).toBe(1);
      expect(box.certificates).toBe(2);
      expect(f.connected).toEqual([machineId, machineId]);
      // Connecting to the person's own sandbox again asks nothing.
      expect(f.confirm).toHaveBeenCalledTimes(1);
    } finally {
      await f.cleanUp();
    }
  });

  it("leaves a sleeping sandbox asleep when the link only tries to reconnect by itself", async () => {
    const box = { state: "running", resumes: 0, certificates: 0, conflicts: 0 };
    const f = await sandboxFixture(instabox(box));
    try {
      await f.manager.resumeAndOpen({ provider: "instabox", remoteId: id });
      f.advance(5 * 60_000);
      box.state = "suspended";
      await expect(f.manager.refreshSshBeforeReconnect(machineId)).rejects.toThrow(/asleep/u);
      expect(box.resumes).toBe(0);
      const shown = f.switcher.view().machines.find((entry) => entry.machineId === machineId);
      expect(shown).toMatchObject({ link: "idle", cloud: { state: "paused" } });
    } finally {
      await f.cleanUp();
    }
  });

  it("says so when the provider no longer has the sandbox", async () => {
    const f = await sandboxFixture(async () =>
      reply({ error: { code: "not_found", message: "no such machine" } }, 404),
    );
    try {
      await expect(f.manager.resumeAndOpen({ provider: "instabox", remoteId: id })).rejects.toThrow(
        /InstaBox no longer has this sandbox/u,
      );
    } finally {
      await f.cleanUp();
    }
  });

  it("waits for a Boat sandbox to finish booting", async () => {
    const states = ["creating", "restoring", "ready"];
    const boat = new BoatProvider({
      pollIntervalMs: 0,
      fetch: async () => reply({ sandbox: { id: "bx_1", name: "vm", state: states.shift() ?? "ready" } }),
    });
    expect((await boat.resumeSandbox("boat_key", "bx_1")).state).toBe("running");
    const stuck = new BoatProvider({
      pollIntervalMs: 0,
      fetch: async () => reply({ sandbox: { id: "bx_1", name: "vm", state: "creating" } }),
    });
    await expect(stuck.resumeSandbox("boat_key", "bx_1")).rejects.toThrow(/still starting/u);
  });
});

describe("Boat", () => {
  const id = "bx_f7k2q9hd";
  const machineId = `ssh:boat-${id}`;

  /** One sandbox whose machine the test sets. Boat moves a sandbox to another machine when it resumes. */
  function boat(box: { state: string; endpoint: string | null; ip: string | null; key: string; busy: string[] }) {
    const requests: string[] = [];
    const fetch: FetchLike = async (input, init) => {
      const path = String(input).replace("https://boat.dev/api/v1", "");
      requests.push(`${init?.method} ${path}`);
      const sandbox = {
        id,
        name: "dev",
        state: box.state,
        type: "default",
        vcpu: 4,
        memoryGB: 8,
        ip: box.ip,
        sshEndpoint: box.endpoint,
      };
      if (path.endsWith("/resume")) {
        box.state = "ready";
        return reply({ ok: true, status: "resuming", sandbox: { ...sandbox, state: "provisioning" } }, 202);
      }
      if (path.includes("/sshkey")) {
        const code = box.busy.shift();
        if (code) return reply({ ok: false, code, message: code, error: { code, message: code } }, 503);
        const { ip: machineIp, endpoint: sshEndpoint, key: hostKey } = box;
        return reply({ ok: true, success: true, machineIp, sshEndpoint, sshUser: "user", hostKey });
      }
      if (path === "/sandboxes") return reply({ ok: true, sandboxes: [sandbox], pageInfo: { hasMore: false } });
      expect(path).toBe(`/sandboxes/${id}`);
      return reply({ ok: true, sandbox });
    };
    return { fetch, requests };
  }

  it("connects with a key that may only use sandboxes, and reads their size", async () => {
    const service = boat({ state: "ready", endpoint: null, ip: "203.0.113.5", key: "ssh-ed25519 AAAAone", busy: [] });
    const provider = new BoatProvider({ fetch: service.fetch });
    expect(await provider.getUsage("boat_key_1")).toEqual({ machines: 1 });
    expect(service.requests).toEqual(["GET /sandboxes"]);
    expect((await provider.listSandboxes("boat_key_1"))[0]?.specs).toEqual({ vcpus: 4, memGiB: 8 });
  });

  it("connects again when the machine after a resume has a new host key on the same address", async () => {
    const box = {
      state: "ready",
      endpoint: "203.0.113.10:22001",
      ip: "fdb0:a7::5",
      key: "ssh-ed25519 AAAAone",
      busy: [] as string[],
    };
    const f = await sandboxFixture(unexpectedFetch, boat(box).fetch);
    const knownHosts = join(f.dir, "ssh", "known_hosts");
    try {
      await f.manager.resumeAndOpen({ provider: "boat", remoteId: id });
      expect(await readFile(knownHosts, "utf8")).toBe("[203.0.113.10]:22001 ssh-ed25519 AAAAone\n");

      f.switcher.disconnect(machineId);
      f.advance(5 * 60_000);
      Object.assign(box, { state: "archived", key: "ssh-ed25519 AAAAtwo", busy: ["ssh_host_key_unavailable"] });
      await f.switcher.connect(machineId);
      expect(await readFile(knownHosts, "utf8")).toBe("[203.0.113.10]:22001 ssh-ed25519 AAAAtwo\n");
      expect(f.connected).toEqual([machineId, machineId]);
    } finally {
      await f.cleanUp();
    }
  });

  it("follows a sandbox that was resumed outside ZLI to its new address", async () => {
    const box = { state: "ready", endpoint: null, ip: "203.0.113.5", key: "ssh-ed25519 AAAAone", busy: [] as string[] };
    const service = boat(box);
    const f = await sandboxFixture(unexpectedFetch, service.fetch);
    try {
      await f.manager.resumeAndOpen({ provider: "boat", remoteId: id });
      f.advance(5 * 60_000);
      await f.manager.refreshSshBeforeReconnect(machineId);
      expect(service.requests.filter((request) => request.includes("/sshkey"))).toHaveLength(1);

      f.advance(5 * 60_000);
      Object.assign(box, { ip: "203.0.113.9", key: "ssh-ed25519 AAAAtwo" });
      await f.manager.refreshSshBeforeReconnect(machineId);
      expect(f.switcher.listConfigs()[0]?.direct).toEqual({ user: "user", hostName: "203.0.113.9", port: 22 });
      expect(await readFile(join(f.dir, "ssh", "known_hosts"), "utf8")).toContain("203.0.113.9 ssh-ed25519 AAAAtwo");
    } finally {
      await f.cleanUp();
    }
  });

  it("says a new sandbox failed when Boat could not get a machine for it", async () => {
    const f = await sandboxFixture(unexpectedFetch, async (_input, init) =>
      reply({ sandbox: { id, name: "dev", state: init?.method === "POST" ? "provisioning" : "cancelled" } }),
    );
    try {
      const created = await f.manager.createAndOpen({ provider: "boat", name: "dev", consentConfirmed: true });
      expect(created.problem).toMatch(/Boat.dev reports an error for dev/u);
      expect(f.switcher.listConfigs()).toHaveLength(1);
    } finally {
      await f.cleanUp();
    }
  });
});

describe("Daytona", () => {
  it("starts a stopped sandbox, pins the gateway key, and keeps the access token out of machines.json", async () => {
    const token = "Zx81tokenZx81tokenZx81";
    let state = "stopped";
    const fetch: FetchLike = async (input, init) => {
      const url = String(input);
      expect(init?.headers?.Authorization).toBe("Bearer dtn_test_key_1");
      if (url.endsWith("/start")) state = "starting";
      else if (url.includes("/ssh-access?expiresInMinutes=60")) {
        return reply({ token, expiresAt: "2999-01-01T00:00:00Z", sshCommand: `ssh -p 2222 ${token}@ssh.example.io` });
      } else if (state === "starting") state = "started";
      return reply({ id: "sb-1", name: "dev", state, cpu: 1, memory: 1, disk: 3, autoStopInterval: 15 });
    };
    const f = await sandboxFixture(fetch);
    try {
      const opened = await f.manager.resumeAndOpen({ provider: "daytona", remoteId: "sb-1", label: "dev" });
      expect(opened.connected).toBe(true);
      expect(f.confirm.mock.calls.map(([request]) => request.title)).toEqual([
        "Open dev in ZLI?",
        "Trust Daytona's SSH server?",
      ]);
      expect(f.hostKeys.trust).toHaveBeenCalledWith({ host: "daytona-sb-1", fingerprint: "SHA256:gateway" });
      const saved = await readFile(join(f.dir, "machines.json"), "utf8");
      expect(saved).not.toContain(token);
      expect(JSON.stringify(f.switcher.view())).not.toContain(token);
      const config = await readFile(f.zliSsh.configPath, "utf8");
      expect(config).toContain(`  User ${token}\n  Port 2222`);

      await f.switcher.remove("ssh:daytona-sb-1");
      expect(f.zliSsh.loginName("daytona-sb-1")).toBeUndefined();
    } finally {
      await f.cleanUp();
    }
  });
});

describe("listing every sandbox", () => {
  it("reads all of Boat's pages", async () => {
    const urls: string[] = [];
    const boat = new BoatProvider({
      fetch: async (input) => {
        urls.push(String(input));
        const second = String(input).endsWith("?cursor=c%2F2");
        return reply({
          sandboxes: [{ id: second ? "bx_2" : "bx_1", name: second ? "two" : "one", state: "running" }],
          pageInfo: second ? { nextCursor: null, hasMore: false } : { nextCursor: "c/2", hasMore: true },
        });
      },
    });
    expect((await boat.listSandboxes("boat_key_1")).map((box) => box.remoteId)).toEqual(["bx_1", "bx_2"]);
    expect(urls).toHaveLength(2);
  });

  it("reads all of Freestyle's pages", async () => {
    const all = Array.from({ length: 130 }, (_, index) => ({ id: `vm-${index}`, state: "paused" }));
    const freestyle = new FreestyleProvider({
      fetch: async (input) => {
        const offset = Number(new URL(String(input)).searchParams.get("offset"));
        return reply({ vms: all.slice(offset, offset + 100), totalCount: all.length });
      },
    });
    expect(await freestyle.listSandboxes("key")).toHaveLength(130);
  });
});

describe("Freestyle", () => {
  it("signs in with an identity for one sandbox, reuses it when renewing, and deletes it with the sandbox", async () => {
    const calls: string[] = [];
    let state = "paused";
    let tokens = 0;
    const fetch: FetchLike = async (input, init) => {
      const path = String(input).replace("https://api.freestyle.sh/v5", "");
      calls.push(`${init?.method} ${path}`);
      expect(init?.headers?.Authorization).toBe("Bearer fs-test-key-1");
      if (path.endsWith("/start")) state = "running";
      if (path === "/identities") return reply({ id: "idn-1", managed: false });
      if (path.endsWith("/permissions/vm")) {
        expect(JSON.parse(String(init?.body ?? ""))).toEqual({ vmId: "vm-1" });
        return reply({});
      }
      if (path.endsWith("/tokens")) return reply({ id: "tok-1", token: `secretToken${++tokens}` });
      return reply({ id: "vm-1", displayName: "dev", state, resources: { cpu: 4, memory: 8192, storage: 32768 } });
    };
    const f = await sandboxFixture(fetch);
    try {
      const opened = await f.manager.resumeAndOpen({ provider: "freestyle", remoteId: "vm-1", label: "dev" });
      expect(opened.connected).toBe(true);
      expect(opened.sandbox.specs).toEqual({ vcpus: 4, memGiB: 8, diskGiB: 32 });
      expect(await readFile(f.zliSsh.configPath, "utf8")).toContain("  User vm-1:secretToken1\n");
      expect(await readFile(join(f.dir, "machines.json"), "utf8")).not.toContain("secretToken");

      f.advance(2 * 60 * 60_000);
      await f.manager.refreshSshBeforeReconnect("ssh:freestyle-vm-1");
      expect(f.zliSsh.loginName("freestyle-vm-1")).toBe("vm-1:secretToken2");
      expect(calls.filter((call) => call === "POST /identities")).toHaveLength(1);

      await f.manager.deleteSandbox({ provider: "freestyle", remoteId: "vm-1" });
      expect(calls.slice(-2)).toEqual(["DELETE /vms/vm-1", "DELETE /identities/idn-1"]);
    } finally {
      await f.cleanUp();
    }
  });
});

describe("exe.dev", () => {
  it("resumes a paused sandbox, accepts a key that is already there, and connects through the gateway", async () => {
    const commands: string[] = [];
    let status = "paused";
    const fetch: FetchLike = async (input, init) => {
      expect(String(input)).toBe("https://exe.dev/exec");
      const command = String(init?.body ?? "");
      commands.push(command);
      if (command.startsWith("resume")) status = "running";
      if (command.startsWith("ssh-key add")) return reply({ error: "this key is already on your account" }, 422);
      return reply({ vms: [{ vm_name: "bloggy", status }] });
    };
    const f = await sandboxFixture(fetch);
    try {
      const opened = await f.manager.resumeAndOpen({ provider: "exe", remoteId: "bloggy" });
      expect(opened.connected).toBe(true);
      expect(commands).toContain("resume --json bloggy");
      expect(commands).toContain(`ssh-key add --json '${TEST_PUBKEY}'`);
      expect(await readFile(f.zliSsh.configPath, "utf8")).toContain("  HostName vm.exe.xyz\n  User vm+bloggy\n");
      await expect(f.manager.stopSandbox({ provider: "exe", remoteId: "bloggy" })).rejects.toThrow(/Pause/u);
    } finally {
      await f.cleanUp();
    }
  });

  it("never puts anything but a plain name into a command", async () => {
    const exe = new ExeProvider({ fetch: unexpectedFetch });
    await expect(exe.deleteSandbox("exe1.KEY", "a b; rm c")).rejects.toThrow(/lowercase letters/u);
    await expect(exe.createSandbox("exe1.KEY", { name: "my_box" })).rejects.toThrow(/lowercase letters/u);
  });
});

describe("Morph Cloud", () => {
  it("waits for a new sandbox to boot, adds ZLI's key once, and signs in with the instance ID", async () => {
    let reads = 0;
    const fetch: FetchLike = async (input, init) => {
      const path = String(input).replace("https://cloud.morph.so/api", "");
      if (path === "/user/ssh-keys") return reply({ detail: "duplicate", error_code: "duplicate_ssh_key" }, 409);
      const box = { id: "morphvm_1", metadata: { name: "dev" }, spec: { vcpus: 2, memory: 4096, disk_size: 16384 } };
      if (path === "/image/morphvm-minimal/boot") {
        expect(JSON.parse(String(init?.body ?? ""))).toEqual({
          vcpus: 2,
          memory: 4096,
          disk_size: 16384,
          metadata: { name: "dev" },
        });
        return reply({ ...box, status: "pending", paused: false });
      }
      expect(path).toBe("/instance/morphvm_1");
      return reply({ ...box, status: ++reads < 3 ? "pending" : "ready", paused: false });
    };
    const f = await sandboxFixture(fetch);
    try {
      const opened = await f.manager.createAndOpen({ provider: "morph", name: "dev", consentConfirmed: true });
      expect(opened.connected).toBe(true);
      expect(reads).toBeGreaterThanOrEqual(3);
      expect(await readFile(f.zliSsh.configPath, "utf8")).toContain(
        "  HostName ssh.cloud.morph.so\n  User morphvm_1\n",
      );
    } finally {
      await f.cleanUp();
    }
  });
});

describe("Agent37", () => {
  it("wakes an instance and reaches it through a local port, without saving the key that opens it", async () => {
    let status = "sleeping";
    const fetch: FetchLike = async (input, init) => {
      const path = String(input).replace("https://api.agent37.com/v1", "");
      expect(init?.headers?.Authorization).toBe("Bearer sk_live_test_key_1");
      if (path === "/ssh-keys") return reply({ error: { code: "ssh_key_exists", message: "exists" } }, 409);
      if (path === "/instances/i-1/start") status = "running";
      return reply({ id: "i-1", name: "dev", status });
    };
    const f = await sandboxFixture(fetch);
    const alias = "agent37-i-1";
    try {
      const opened = await f.manager.resumeAndOpen({ provider: "agent37", remoteId: "i-1" });
      expect(opened.connected).toBe(true);
      const port = f.switcher.listConfigs()[0]?.direct?.port;
      expect(f.hostKeys.pin).toHaveBeenCalledWith(alias, { hostName: "127.0.0.1", port });
      // The connection itself proves which sandbox it is, so there is no fingerprint to ask about.
      expect(f.hostKeys.scan).not.toHaveBeenCalled();
      expect(await readFile(f.zliSsh.configPath, "utf8")).toContain(
        `Host ${alias}\n  HostName 127.0.0.1\n  User root\n  Port ${port}\n  HostKeyAlias ${alias}\n`,
      );
      expect(await readFile(join(f.dir, "machines.json"), "utf8")).not.toContain("sk_live");

      // The port is still open, so a reconnect needs nothing new.
      f.advance(60_000);
      await f.manager.refreshSshBeforeReconnect(opened.view.machines[1]?.machineId ?? "");
      expect(f.hostKeys.pin).toHaveBeenCalledTimes(1);
      // After a restart it is closed, and access is made again.
      f.manager.forget(alias);
      f.advance(60_000);
      await f.manager.refreshSshBeforeReconnect(opened.view.machines[1]?.machineId ?? "");
      expect(f.hostKeys.pin).toHaveBeenCalledTimes(2);
    } finally {
      f.manager.forget(alias);
      await f.cleanUp();
    }
  });
});

describe("cloud servers", () => {
  it("makes a server with ZLI's key in the cheapest place that has one, and asks about its host key", async () => {
    const tried: string[] = [];
    let reads = 0;
    const fetch: FetchLike = async (input, init) => {
      const path = String(input).replace("https://api.hetzner.cloud/v1", "");
      const made = (status: string) => ({
        id: 7,
        name: "dev",
        status,
        labels: { zli: "true" },
        public_net: { ipv4: { ip: "203.0.113.7" } },
        server_type: { cores: 2, memory: 4, disk: 40 },
      });
      if (path.startsWith("/ssh_keys?")) return reply({ ssh_keys: [{ id: 3, public_key: TEST_PUBKEY }] });
      if (path.startsWith("/server_types?")) {
        const type = (name: string, memory: number, prices: Array<[string, string]>) => ({
          name,
          architecture: "x86",
          cores: 2,
          memory,
          prices: prices.map(([location, gross]) => ({ location, price_hourly: { gross } })),
        });
        return reply({
          server_types: [
            type("small", 2, [["fsn1", "0.001"]]),
            type("cx23", 4, [
              ["ash", "0.009"],
              ["fsn1", "0.005"],
              ["nbg1", "0.006"],
            ]),
          ],
        });
      }
      if (path === "/servers") {
        const body = JSON.parse(String(init?.body));
        expect(body).toMatchObject({ name: "dev", server_type: "cx23", ssh_keys: [3], labels: { zli: "true" } });
        tried.push(body.location);
        if (tried.length === 1) return reply({ error: { code: "resource_unavailable", message: "sold out" } }, 412);
        return reply({ server: made("initializing") }, 201);
      }
      expect(path).toBe("/servers/7");
      return reply({ server: made(++reads < 2 ? "starting" : "running") });
    };
    const f = await sandboxFixture(fetch);
    f.hostKeys.scan.mockRejectedValueOnce(new Error("The host did not offer a key."));
    try {
      const opened = await f.manager.createAndOpen({ provider: "hetzner", name: "dev", consentConfirmed: true });
      expect(opened.connected).toBe(true);
      expect(tried).toEqual(["fsn1", "nbg1"]);
      expect(await readFile(f.zliSsh.configPath, "utf8")).toContain(
        "  HostName 203.0.113.7\n  User root\n  Port 22\n  HostKeyAlias hetzner-7\n",
      );
      expect(f.hostKeys.trust).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(f.confirm.mock.calls)).not.toMatch(/free|trial|\$|€/iu);
    } finally {
      await f.cleanUp();
    }
  });

  it("never deletes a server it did not make", async () => {
    const methods: string[] = [];
    const f = await sandboxFixture(async (_input, init) => {
      methods.push(init?.method ?? "GET");
      return reply({ server: { id: 9, name: "production", status: "running", labels: {} } });
    });
    try {
      await expect(f.manager.deleteSandbox({ provider: "hetzner", remoteId: "9" })).rejects.toThrow(/did not make/u);
      expect(methods).toEqual(["GET"]);
      expect(f.confirm).not.toHaveBeenCalled();
    } finally {
      await f.cleanUp();
    }
  });
});

describe("a new machine that cannot be reached yet", () => {
  function agent37() {
    const requests: string[] = [];
    let failReads = 0;
    let status = "running";
    const fetch: FetchLike = async (input, init) => {
      const path = `${init?.method} ${String(input).replace("https://api.agent37.com/v1", "")}`;
      requests.push(path);
      if (path === "POST /ssh-keys") return reply({ id: "key-1" });
      if (init?.method === "GET" && failReads > 0) {
        failReads -= 1;
        return reply({ error: { code: "internal", message: "Try later" } }, 503);
      }
      const answer = { id: "i-1", name: "dev", status };
      if (init?.method === "GET") status = "running";
      return reply(answer);
    };
    return {
      fetch,
      requests,
      failReads: (count: number) => {
        failReads = count;
      },
      startAs: (next: string) => {
        status = next;
      },
    };
  }
  const input = { provider: "agent37", name: "dev", consentConfirmed: true } as const;

  it("stays in ZLI with its reason, and opening it makes no second one", async () => {
    const service = agent37();
    const f = await sandboxFixture(service.fetch);
    try {
      f.hostKeys.pin.mockRejectedValue(new Error("The host did not offer a key."));
      const created = await f.manager.createAndOpen(input);
      expect(created).toMatchObject({ connected: false, sandbox: { remoteId: "i-1" } });
      expect(created.problem).toMatch(/dev was created, but ZLI could not connect to it.*did not offer a key/u);
      expect(f.switcher.listConfigs()).toMatchObject([{ label: "dev", cloud: { remoteId: "i-1" } }]);
      const shown = f.switcher.view().machines[1];
      expect(shown).toMatchObject({ link: "failed", problem: { message: expect.stringContaining("offer a key") } });

      f.hostKeys.pin.mockResolvedValue(undefined);
      const opened = await f.manager.resumeAndOpen({ provider: "agent37", remoteId: "i-1" });
      expect(opened.connected).toBe(true);
      expect(service.requests.filter((request) => request === "POST /instances")).toHaveLength(1);
    } finally {
      f.manager.forget("agent37-i-1");
      await f.cleanUp();
    }
  });

  it("has ZLI's key from its first start", async () => {
    const service = agent37();
    const f = await sandboxFixture(service.fetch);
    try {
      await f.manager.createAndOpen(input);
      expect(service.requests.indexOf("POST /ssh-keys")).toBeLessThan(service.requests.indexOf("POST /instances"));
    } finally {
      f.manager.forget("agent37-i-1");
      await f.cleanUp();
    }
  });

  it("survives a service that fails for a moment while the machine starts", async () => {
    const service = agent37();
    service.startAs("provisioning");
    service.failReads(2);
    const f = await sandboxFixture(service.fetch);
    try {
      expect((await f.manager.createAndOpen(input)).connected).toBe(true);
    } finally {
      f.manager.forget("agent37-i-1");
      await f.cleanUp();
    }
  });

  it("is not made twice while the first one is still being made", async () => {
    const service = agent37();
    let answer = () => {};
    const held = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const f = await sandboxFixture(async (url, init) => {
      if (init?.method === "POST" && String(url).endsWith("/instances")) await held;
      return service.fetch(url, init);
    });
    try {
      const first = f.manager.createAndOpen(input);
      await expect(f.manager.createAndOpen(input)).rejects.toThrow(/still creating a machine on Agent37/u);
      answer();
      expect((await first).connected).toBe(true);
      expect(service.requests.filter((request) => request === "POST /instances")).toHaveLength(1);
    } finally {
      f.manager.forget("agent37-i-1");
      await f.cleanUp();
    }
  });

  it("may exist when the service never answered, and ZLI says so", async () => {
    const f = await sandboxFixture(async (url) => {
      if (String(url).endsWith("/ssh-keys")) return reply({ id: "key-1" });
      throw new Error("The operation was aborted due to timeout");
    });
    try {
      await expect(f.manager.createAndOpen(input)).rejects.toThrow(/does not know if Agent37 made the machine/u);
    } finally {
      await f.cleanUp();
    }
  });
});

describe("a Boat sandbox in an error state", () => {
  it("is started again after asking, since Boat can restore it from its last snapshot", async () => {
    let state = "error";
    const requests: string[] = [];
    const f = await sandboxFixture(unexpectedFetch, async (url, init) => {
      requests.push(`${init?.method} ${String(url)}`);
      if (String(url).endsWith("/resume")) state = "ready";
      if (String(url).includes("/sshkey")) {
        return reply({ machineIp: "203.0.113.5", sshUser: "user", hostKey: "ssh-ed25519 AAAAone" });
      }
      return reply({ sandbox: { id: "bx_1", name: "dev", state } });
    });
    try {
      const opened = await f.manager.resumeAndOpen({ provider: "boat", remoteId: "bx_1" });
      expect(opened.connected).toBe(true);
      expect(f.confirm).toHaveBeenCalledWith(expect.objectContaining({ title: "Restart dev?" }));
      expect(requests.filter((request) => request.endsWith("/resume"))).toHaveLength(1);
    } finally {
      await f.cleanUp();
    }
  });
});

describe("InstaBox's current answers", () => {
  it("reads every page, and the size, template, and pause time", async () => {
    const machine = (id: string) => ({
      id,
      state: "running",
      template: "devbox",
      spec: { vcpus: 4, memMiB: 8192 },
      autoSuspendAfterSeconds: 3600,
    });
    const provider = new InstaboxProvider({
      fetch: async (url) =>
        String(url).includes("cursor=two")
          ? reply({ machines: [machine("m_2")], nextCursor: null })
          : reply({ machines: [machine("m_1")], nextCursor: "two" }),
    });
    const boxes = await provider.listSandboxes("ibk_key");
    expect(boxes.map((box) => box.remoteId)).toEqual(["m_1", "m_2"]);
    expect(boxes[0]).toMatchObject({ templateId: "devbox", specs: { vcpus: 4, memGiB: 8 }, autoPauseMinutes: 60 });
  });

  it("says which limit was reached in InstaBox's own words", async () => {
    const provider = new InstaboxProvider({
      fetch: async () => reply({ error: { code: "quota_exceeded", message: "Snapshot storage is full." } }, 403),
    });
    await expect(provider.listSandboxes("ibk_key")).rejects.toThrow("Snapshot storage is full.");
  });
});
