import type { RemoteMachineConfig } from "@zli-v2/contracts";
import type { ConnectConfig } from "ssh2";
import { describe, expect, it } from "vitest";

import { fingerprintOf } from "./hostKeys.js";
import { sshArgs } from "./sshCommand.js";
import { authorizeKeyCommand, authorizeWithPassword, HostNotTrustedError, sshConfigText } from "./zliSsh.js";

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
