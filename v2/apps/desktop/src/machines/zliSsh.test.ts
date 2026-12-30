import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { RemoteMachineConfig } from "@zli-v2/contracts";
import type { ConnectConfig } from "ssh2";
import { describe, expect, it } from "vitest";

import { fingerprintOf } from "./hostKeys.js";
import { sshArgs } from "./sshCommand.js";
import {
  authorizeKeyCommand,
  authorizeWithPassword,
  formatCertAuthorityLine,
  formatKnownHostsKeyLine,
  HostNotTrustedError,
  sshConfigText,
  ZliSsh,
} from "./zliSsh.js";

const PUBLIC_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq7c4f0dQ2cYh3l3mWb7yJ3k9Q1t6s8u0v2w4x6y8z0 zli@desk";
const HOST_KEY = Buffer.from("host key blob");
const TARGET = { user: "me", hostName: "192.168.1.50", port: 22 };

describe("ZLI's own SSH config", () => {
  it("lists only machines added by address, each with ZLI's key", () => {
    const machines: RemoteMachineConfig[] = [
      { machineId: "ssh:devbox", host: "devbox", label: "devbox", launcher: "zli-remote" },
      {
        machineId: "ssh:192.168.1.50-2222",
        host: "192.168.1.50-2222",
        label: "me@192.168.1.50:2222",
        launcher: "~/.zli/bin/zli-remote",
        direct: { user: "me", hostName: "192.168.1.50", port: 2222 },
      },
    ];
    const text = sshConfigText(machines, "C:\\Users\\me\\AppData\\Roaming\\ZLI\\ssh\\id_ed25519");
    expect(text).not.toContain("Host devbox");
    expect(text).toContain(
      [
        "Host 192.168.1.50-2222",
        "  HostName 192.168.1.50",
        "  User me",
        "  Port 2222",
        '  IdentityFile "C:/Users/me/AppData/Roaming/ZLI/ssh/id_ed25519"',
      ].join("\n"),
    );
  });

  it("is passed with -F only for a machine added by address", () => {
    const base = {
      host: "devbox",
      knownHosts: "UserKnownHostsFile=x",
      launcher: "zli-remote",
      verb: "status",
    } as const;
    expect(sshArgs(base)).not.toContain("-F");
    expect(sshArgs({ ...base, configFile: "/zli/ssh/config" }).slice(0, 2)).toEqual(["-F", "/zli/ssh/config"]);
  });

  it("writes isolated per-machine CertificateFile entries, removes legacy shared cert, and prunes removed hosts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zli-ssh-certs-"));
    try {
      const ssh = new ZliSsh(dir, {
        spawner: (() => {
          throw new Error("unexpected");
        }) as never,
        env: {},
      });
      await ssh.writeConfig([]);
      await writeFile(`${ssh.keyPath}-cert.pub`, "legacy shared cert\n", "utf8");

      const machines: RemoteMachineConfig[] = [
        {
          machineId: "ssh:instabox-m1",
          host: "instabox-m1",
          label: "box-1",
          launcher: "~/.zli/bin/zli-remote",
          direct: { user: "m1", hostName: "m1.instabox.sh", port: 2222 },
        },
        {
          machineId: "ssh:instabox-m2",
          host: "instabox-m2",
          label: "box-2",
          launcher: "~/.zli/bin/zli-remote",
          direct: { user: "m2", hostName: "m2.instabox.sh", port: 2222 },
        },
      ];
      const cert1 = await ssh.writeCertificate("instabox-m1", "ssh-ed25519-cert-v01@openssh.com CERT1");
      const cert2 = await ssh.writeCertificate("instabox-m2", "ssh-ed25519-cert-v01@openssh.com CERT2");
      expect(existsSync(`${ssh.keyPath}-cert.pub`)).toBe(false);

      await ssh.writeConfig(machines);
      const config = await readFile(ssh.configPath, "utf8");
      expect(config).toContain(`CertificateFile "${cert1.replace(/\\/gu, "/")}"`);
      expect(config).toContain(`CertificateFile "${cert2.replace(/\\/gu, "/")}"`);
      expect(config).toContain("  IdentitiesOnly yes");
      expect(await readFile(cert1, "utf8")).toContain("CERT1");
      expect(await readFile(cert2, "utf8")).toContain("CERT2");

      // Removing m1 prunes its cert while preserving m2
      await ssh.writeConfig(machines.slice(1));
      expect(existsSync(cert1)).toBe(false);
      expect(existsSync(cert2)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("pins known_hosts lines strictly and refuses conflicting host keys", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zli-known-hosts-"));
    try {
      const ssh = new ZliSsh(dir, {
        spawner: (() => {
          throw new Error("unexpected");
        }) as never,
        env: {},
      });
      const knownHostsPath = join(dir, "ssh", "known_hosts");

      const port22 = formatKnownHostsKeyLine("203.0.113.10", 22, "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKeyOne");
      const portFwd = formatKnownHostsKeyLine("203.0.113.10", 22001, "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKeyFwd");
      expect(port22).toBe("203.0.113.10 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKeyOne");
      expect(portFwd).toBe("[203.0.113.10]:22001 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKeyFwd");

      const caPort22 = formatCertAuthorityLine(
        "ssh.instabox.sh",
        22,
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICaKey22 instabox-ca",
      );
      const caPort2222 = formatCertAuthorityLine(
        "ssh.instabox.sh",
        2222,
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICaKey2222",
      );
      expect(caPort22).toBe("@cert-authority ssh.instabox.sh ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICaKey22");
      expect(caPort2222).toBe("@cert-authority [ssh.instabox.sh]:2222 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICaKey2222");
      expect(() => formatCertAuthorityLine("ssh.instabox.sh", 2222, "ssh-ed25519 AAAA\n* ssh-ed25519 EVIL")).toThrow(
        /malformed SSH CA public key/i,
      );

      await ssh.addKnownHostsLine(knownHostsPath, port22);
      await ssh.addKnownHostsLine(knownHostsPath, port22); // idempotent
      await ssh.addKnownHostsLine(knownHostsPath, portFwd);
      await ssh.addKnownHostsLine(knownHostsPath, caPort2222);
      await ssh.addKnownHostsLine(knownHostsPath, "@cert-authority *.instabox.sh ssh-ed25519 AAAACAKEY");
      await expect(ssh.addKnownHostsLine(knownHostsPath, "@cert-authority * ssh-ed25519 AAAAWILD")).rejects.toThrow(
        /malformed @cert-authority/i,
      );

      const conflicting = formatKnownHostsKeyLine("203.0.113.10", 22, "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDiffKey");
      await expect(ssh.addKnownHostsLine(knownHostsPath, conflicting)).rejects.toThrow(
        /different ssh-ed25519 host key/i,
      );

      await ssh.addKnownHostsLine(knownHostsPath, conflicting, { replace: true });
      const lines = (await readFile(knownHostsPath, "utf8")).trim().split("\n");
      expect(lines).toEqual([portFwd, caPort2222, "@cert-authority *.instabox.sh ssh-ed25519 AAAACAKEY", conflicting]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("authorizeKeyCommand", () => {
  it("adds the key once and keeps the folder private", () => {
    const command = authorizeKeyCommand(PUBLIC_KEY);
    expect(command).toContain("chmod 700 ~/.ssh");
    expect(command).toContain(`grep -qxF '${PUBLIC_KEY}' ~/.ssh/authorized_keys ||`);
  });

  it("refuses anything that is not a plain ed25519 key", () => {
    expect(() => authorizeKeyCommand("ssh-ed25519 AAAA' ; rm -rf ~ ; '")).toThrow();
    expect(() => authorizeKeyCommand("ssh-rsa AAAAB3Nza me@x")).toThrow();
  });
});

describe("authorizeWithPassword", () => {
  /** A stand-in for ssh2 that runs the host key check first, as the real handshake does. */
  function fakeHost(hostKey: Buffer, result = { code: 0, stderr: "" }) {
    const seen: { passwordSent: boolean; command?: string } = { passwordSent: false };
    const connect = async (config: ConnectConfig, command: string) => {
      const verify = config.hostVerifier as (key: Buffer) => boolean;
      if (!verify(hostKey)) throw new Error("Host denied (verification failed)");
      seen.passwordSent = config.password !== undefined;
      seen.command = command;
      return result;
    };
    return { seen, connect };
  }

  it("sends the password only to a host whose key is trusted", async () => {
    const host = fakeHost(Buffer.from("someone else's key"));
    await expect(
      authorizeWithPassword(
        {
          target: TARGET,
          password: "pw",
          publicKey: PUBLIC_KEY,
          trusted: [{ type: "ssh-ed25519", fingerprint: fingerprintOf(HOST_KEY.toString("base64")) }],
        },
        { connect: host.connect },
      ),
    ).rejects.toBeInstanceOf(HostNotTrustedError);
    expect(host.seen.passwordSent).toBe(false);
  });

  it("refuses before connecting when no key is trusted yet", async () => {
    const host = fakeHost(HOST_KEY);
    await expect(
      authorizeWithPassword(
        { target: TARGET, password: "pw", publicKey: PUBLIC_KEY, trusted: [] },
        { connect: host.connect },
      ),
    ).rejects.toBeInstanceOf(HostNotTrustedError);
    expect(host.seen.command).toBeUndefined();
  });

  it("adds ZLI's key on a trusted host", async () => {
    const host = fakeHost(HOST_KEY);
    await authorizeWithPassword(
      {
        target: TARGET,
        password: "pw",
        publicKey: PUBLIC_KEY,
        trusted: [{ type: "ssh-ed25519", fingerprint: fingerprintOf(HOST_KEY.toString("base64")) }],
      },
      { connect: host.connect },
    );
    expect(host.seen.command).toContain(PUBLIC_KEY);
  });

  it("says when the host rejects the password", async () => {
    const connect = async () => {
      throw new Error("All configured authentication methods failed");
    };
    const trusted = [{ type: "ssh-ed25519", fingerprint: fingerprintOf(HOST_KEY.toString("base64")) }];
    await expect(
      authorizeWithPassword(
        { target: TARGET, password: "wrong", publicKey: PUBLIC_KEY, trusted },
        {
          connect: async (config) => {
            (config.hostVerifier as (key: Buffer) => boolean)(HOST_KEY);
            return connect();
          },
        },
      ),
    ).rejects.toThrow("The host did not accept that password.");
  });
});
