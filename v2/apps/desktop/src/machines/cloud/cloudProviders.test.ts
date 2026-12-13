import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import type { KeychainCodec } from "../../security/secretsKey.js";
import { MachineStore } from "../MachineStore.js";
import { MachineSwitcher } from "../MachineSwitcher.js";
import type { RemoteMachine } from "../RemoteMachine.js";
import type { ZliSsh } from "../zliSsh.js";
import { BoatProvider } from "./BoatProvider.js";
import { CloudMachineManager } from "./CloudMachineManager.js";
import type { FetchLike } from "./CloudProvider.js";
import { CloudSecretStore } from "./CloudSecretStore.js";
import { InstaboxProvider } from "./InstaboxProvider.js";
import { redactCloudSecrets, safeKeyHint } from "./redact.js";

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
  it("sends X-API-Key header, Idempotency-Key, polls operations, and issues SSH certs", async () => {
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
      if (url.endsWith("/v1/machines") && init?.method === "POST") {
        return {
          ok: true,
          status: 202,
          text: async () => JSON.stringify({ id: "op_123", state: "running", machineId: "m_abc" }),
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
              machine: { id: "m_abc", name: "devbox", state: "running", vcpus: 4, memMiB: 8192, persistentDiskGiB: 20 },
            }),
        };
      }
      if (url.endsWith("/v1/machines/m_abc/connections")) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              host: "ssh.instabox.sh",
              port: 2222,
              username: "m_abc",
              certificate: "ssh-ed25519-cert-v01@openssh.com AAAACERT",
              knownHostsLine: "@cert-authority *.instabox.sh ssh-ed25519 AAAACA",
            }),
        };
      }
      return { ok: false, status: 404, text: async () => JSON.stringify({ error: { code: "not_found" } }) };
    };

    const provider = new InstaboxProvider({
      apiUrl: "https://api.instabox.test",
      fetch: fakeFetch,
      idempotencyKey: () => "idem-1",
    });
    const usage = await provider.getUsage("ibk_secret_token_999");
    expect(usage).toEqual({ machines: 0, limit: 1, planName: "free" });

    const created = await provider.createSandbox("ibk_secret_token_999", { name: "devbox" });
    expect(created.remoteId).toBe("m_abc");
    expect(created.specs).toEqual({ vcpus: 4, memGiB: 8, diskGiB: 20 });

    const ssh = await provider.issueSshAccess("ibk_secret_token_999", "m_abc", "ssh-ed25519 AAAAkey zli@test");
    expect(ssh.host).toBe("ssh.instabox.sh");
    expect(ssh.port).toBe(2222);
    expect(ssh.certificate).toContain("ssh-ed25519-cert-v01");

    // Verify API key was sent only in header, never in URL, and Idempotency-Key was sent on POST create
    for (const call of calls) {
      expect(call.url).not.toContain("ibk_secret_token_999");
      expect(call.headers?.["X-API-Key"]).toBe("ibk_secret_token_999");
    }
    const postCreate = calls.find((c) => c.url.endsWith("/v1/machines") && c.method === "POST");
    expect(postCreate?.headers?.["Idempotency-Key"]).toBe("idem-1");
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
  it("lists, creates, resumes, stops, and maps trial limit errors", async () => {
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
});

describe("CloudMachineManager", () => {
  it("enforces explicit provisioning consent and native confirmation before creating an InstaBox machine", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zli-cloud-mgr-"));
    try {
      const store = new MachineStore(join(dir, "machines.json"));
      const secrets = new CloudSecretStore(join(dir, "cloud-keys.json"), memoryKeychain(true));
      const confirm = vi.fn(async () => true);

      const switcher = new MachineSwitcher({
        store,
        makeRemote: (config) =>
          ({
            config,
            managed: true,
            summary: () => ({
              machineId: config.machineId,
              kind: "ssh" as const,
              label: config.label,
              host: config.host,
              ...(config.cloud ? { cloud: config.cloud } : {}),
              link: "idle" as const,
              runtime: "unknown" as const,
            }),
            onChange: () => () => undefined,
            subscribe: () => () => undefined,
            subscribeTerminal: () => () => undefined,
            viewable: () => false,
            disconnect: () => undefined,
            dispose: () => undefined,
          }) as unknown as RemoteMachine,
        confirm,
        reloadWindow: () => undefined,
        hideLocalViews: () => undefined,
        send: () => undefined,
        localPlatform: "windows",
      });

      const certs: string[] = [];
      const knownHostsLines: string[] = [];
      const fakeSsh = {
        publicKey: async () => "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey zli@test",
        writeCertificate: async (cert: string) => {
          certs.push(cert);
        },
        addKnownHostsLine: async (_path: string, line: string) => {
          knownHostsLines.push(line);
        },
      } as unknown as ZliSsh;

      const instabox = new InstaboxProvider({
        fetch: async (input, init) => {
          const url = String(input);
          if (url.endsWith("/v1/usage")) {
            return {
              ok: true,
              status: 200,
              text: async () => JSON.stringify({ machines: 0, limits: { maxMachines: 1 } }),
            };
          }
          if (url.endsWith("/v1/machines") && init?.method === "POST") {
            return {
              ok: true,
              status: 200,
              text: async () =>
                JSON.stringify({ id: "m_free1", name: "my-box", state: "running", vcpus: 4, memMiB: 8192 }),
            };
          }
          if (url.endsWith("/v1/machines/m_free1")) {
            return {
              ok: true,
              status: 200,
              text: async () =>
                JSON.stringify({ id: "m_free1", name: "my-box", state: "running", vcpus: 4, memMiB: 8192 }),
            };
          }
          if (url.endsWith("/v1/machines/m_free1/connections")) {
            return {
              ok: true,
              status: 200,
              text: async () =>
                JSON.stringify({
                  host: "ssh.instabox.sh",
                  port: 2222,
                  username: "m_free1",
                  certificate: "ssh-ed25519-cert-v01@openssh.com CERTDATA",
                  knownHostsLine: "@cert-authority *.instabox.sh ssh-ed25519 CAKEY",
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
        zliSsh: fakeSsh,
        zliKnownHostsPath: join(dir, "known_hosts"),
        confirm,
      });

      await manager.saveKey("instabox", "ibk_valid_key_12345");

      // Missing consent must reject before confirmation or network call
      await expect(
        manager.createAndOpen({ provider: "instabox", name: "my-box", consentConfirmed: false }),
      ).rejects.toThrow(/consent/i);
      expect(confirm).not.toHaveBeenCalled();

      // Declined native confirmation must not provision
      confirm.mockResolvedValueOnce(false);
      await expect(
        manager.createAndOpen({ provider: "instabox", name: "my-box", consentConfirmed: true }),
      ).rejects.toThrow(/cancelled/i);
      expect(switcher.listConfigs()).toHaveLength(0);

      // Approved creation registers cloud machine and writes SSH cert + known_hosts
      const created = await manager.createAndOpen({ provider: "instabox", name: "my-box", consentConfirmed: true });
      expect(created.sandbox.remoteId).toBe("m_free1");
      expect(certs).toHaveLength(1);
      expect(knownHostsLines).toHaveLength(1);
      expect(
        created.view.machines.some((m) => m.cloud?.provider === "instabox" && m.cloud.remoteId === "m_free1"),
      ).toBe(true);
      expect(existsSync(join(dir, "machines.json"))).toBe(true);
      const savedMachines = await readFile(join(dir, "machines.json"), "utf8");
      expect(savedMachines).not.toContain("ibk_valid_key_12345");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
