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
import { InstaboxProvider } from "./InstaboxProvider.js";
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
  let link: "idle" | "connected" = "idle";
  let runtime: "unknown" | "running" = "unknown";
  const listeners = new Set<() => void>();
  const remote = {
    get config() {
      return currentConfig;
    },
    managed: false,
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
    }),
    connect: async () => {
      onConnect(currentConfig);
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
      calls.push({ url, method: init?.method, headers: init?.headers, body: init?.body });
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
        if (init?.body) seenBodies.push(init.body);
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
            const parsed = JSON.parse(init.body ?? "{}") as { name?: string };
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
        providers: { instabox, boat },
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

  it("requires explicit SSH key authorization for existing Boat sandboxes, pins hostKey, and connects", async () => {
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
          if (url.endsWith("/limits")) {
            return {
              ok: true,
              status: 200,
              text: async () => JSON.stringify({ plan: "trial", concurrentSandboxes: 2 }),
            };
          }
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
        providers: { instabox, boat },
        switcher,
        zliSsh,
        zliKnownHostsPath: knownHostsPath,
        confirm,
      });

      await manager.saveKey("boat", "boat_secret_key_999");

      // Declining explicit SSH key authorization prevents POST /sandboxes/{id}/sshkey
      confirm.mockResolvedValueOnce(false);
      await expect(
        manager.resumeAndOpen({ provider: "boat", remoteId: "bx_exist01", label: "existing-vm" }),
      ).rejects.toThrow(/authorization was cancelled/i);
      expect(sshKeyPostCount).toBe(0);
      expect(confirm).toHaveBeenCalledWith(
        expect.objectContaining({
          title: expect.stringContaining("Authorize ZLI's SSH key on existing-vm"),
        }),
      );

      // Approving explicit SSH key authorization calls /sshkey, pins hostKey, and connects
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
