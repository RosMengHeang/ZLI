import { existsSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  fingerprintOf,
  HostKeyTrust,
  knownHostsName,
  normalizeFingerprint,
  parseKeyscan,
  parseSshConfigDump,
} from "./hostKeys.js";
import { fakeSpawner, type SpawnCall } from "./testing/fakeSsh.js";

// A throwaway key blob made for this test. It is not anyone's host key.
const KEY = Buffer.from("zli test host key, not a real key").toString("base64");
const OTHER_KEY = Buffer.from("another throwaway key").toString("base64");

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function host(respondKeyscan = `devbox.lab ssh-ed25519 ${KEY}\n`, known = false) {
  return fakeSpawner((call: SpawnCall) => {
    if (call.tool === "ssh") {
      call.child.output.write("hostname devbox.lab\nport 2222\nuser dev\n");
      call.child.exit(0);
    } else if (call.tool === "ssh-keyscan") {
      call.child.output.write(respondKeyscan);
      call.child.exit(0);
    } else {
      if (known) call.child.output.write("# Host [devbox.lab]:2222 found\n");
      call.child.exit(known ? 0 : 1);
    }
  });
}

async function trustFixture(options: { keyscan?: string; known?: boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "zli-hostkeys-"));
  dirs.push(dir);
  const userKnownHosts = join(dir, "user_known_hosts");
  await writeFile(userKnownHosts, "");
  const zliKnownHosts = join(dir, "zli", "known_hosts");
  const fake = host(options.keyscan, options.known);
  const trust = new HostKeyTrust({
    spawner: fake.spawner,
    env: { PATH: "x" },
    userKnownHosts: [userKnownHosts],
    zliKnownHosts,
  });
  return { trust, zliKnownHosts, calls: fake.calls };
}

describe("host key parsing", () => {
  it("resolves the alias with ssh -G and names it as known_hosts does", () => {
    const resolved = parseSshConfigDump("hostname devbox.lab\nport 2222\n");
    expect(knownHostsName(resolved)).toBe("[devbox.lab]:2222");
    expect(knownHostsName({ hostName: "a.b", port: 22 })).toBe("a.b");
    expect(knownHostsName({ hostName: "a.b", port: 22, keyAlias: "alias" })).toBe("alias");
    expect(() => parseSshConfigDump("hostname -oProxyCommand=x\nport 22\n")).toThrow();
  });

  it("fingerprints keys like ssh-keygen -l and accepts pasted forms", () => {
    const fingerprint = fingerprintOf(KEY);
    expect(fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/u);
    expect(normalizeFingerprint(fingerprint)).toBe(fingerprint);
    expect(normalizeFingerprint(fingerprint.slice(7))).toBe(fingerprint);
    expect(normalizeFingerprint(`256 ${fingerprint} root@devbox (ED25519)`)).toBe(fingerprint);
    expect(normalizeFingerprint("MD5:aa:bb")).toBeUndefined();
    expect(parseKeyscan(`# devbox SSH-2.0\nh ssh-ed25519 ${KEY}\nh ssh-ed25519 ${KEY}\nbad line\n`)).toHaveLength(1);
  });
});

describe("HostKeyTrust", () => {
  it("scans without trusting anything", async () => {
    const { trust, zliKnownHosts } = await trustFixture();
    const scan = await trust.scan("devbox");
    expect(scan).toMatchObject({ host: "devbox", hostName: "devbox.lab", port: 2222 });
    expect(scan.keys).toEqual([{ type: "ssh-ed25519", fingerprint: fingerprintOf(KEY) }]);
    await expect(readFile(zliKnownHosts, "utf8")).rejects.toThrow();
  });

  it("trusts only the key whose fingerprint the person checked, in ZLI's own file", async () => {
    const { trust, zliKnownHosts, calls } = await trustFixture();
    await trust.trust({ host: "devbox", fingerprint: fingerprintOf(KEY) });
    expect(await readFile(zliKnownHosts, "utf8")).toBe(`[devbox.lab]:2222 ssh-ed25519 ${KEY}\n`);
    expect(calls.find((call) => call.tool === "ssh-keyscan")?.args).toEqual([
      "-T",
      "10",
      "-p",
      "2222",
      "-t",
      "ed25519,ecdsa,rsa",
      "--",
      "devbox.lab",
    ]);
  });

  it("refuses a fingerprint the host does not offer, as when someone sits in between", async () => {
    const { trust, zliKnownHosts } = await trustFixture({ keyscan: `devbox.lab ssh-ed25519 ${OTHER_KEY}\n` });
    await expect(trust.trust({ host: "devbox", fingerprint: fingerprintOf(KEY) })).rejects.toThrow(
      /Nothing was trusted/u,
    );
    await expect(readFile(zliKnownHosts, "utf8")).rejects.toThrow();
  });

  it("never replaces a key known_hosts already has", async () => {
    const { trust } = await trustFixture({ known: true });
    await expect(trust.trust({ host: "devbox", fingerprint: fingerprintOf(KEY) })).rejects.toThrow(/does not replace/u);
  });
});

/** What ssh-keyscan on Windows prints for a server that offers a key exchange it cannot do. */
const UNREADABLE =
  "# devbox.lab:2222 SSH-2.0-OpenSSH_9.9\nchoose_kex: unsupported KEX method sntrup761x25519-sha512@openssh.com\n";

/** A host ssh-keyscan gets no key from. `saved` is what ssh writes to the known_hosts file it was given. */
async function noKeyscanFixture(options: { keyscanError: string; saved?: string; sshError?: string }) {
  const dir = await mkdtemp(join(tmpdir(), "zli-hostkeys-"));
  dirs.push(dir);
  const zliKnownHosts = join(dir, "known_hosts");
  const files: string[] = [];
  const fake = fakeSpawner((call: SpawnCall) => {
    if (call.tool === "ssh-keyscan") {
      call.child.errors.write(options.keyscanError);
      call.child.exit(1);
    } else if (call.args.includes("-G")) {
      call.child.output.write("hostname devbox.lab\nport 2222\n");
      call.child.exit(0);
    } else {
      const option = call.args.find((arg) => arg.startsWith("UserKnownHostsFile="));
      const file = option?.slice("UserKnownHostsFile=".length).replace(/"/gu, "") ?? "";
      files.push(file);
      if (options.saved) writeFileSync(file, options.saved);
      call.child.errors.write(options.sshError ?? "zli@devbox.lab: Permission denied (publickey).\n");
      call.child.exit(255);
    }
  });
  const trust = new HostKeyTrust({ spawner: fake.spawner, env: { PATH: "x" }, userKnownHosts: [], zliKnownHosts });
  const reads = () => fake.calls.filter((call) => call.tool === "ssh" && !call.args.includes("-G"));
  return { trust, zliKnownHosts, files, reads };
}

describe("a server ssh-keyscan cannot read", () => {
  const saved = `[devbox.lab]:2222 ssh-ed25519 ${KEY}\n`;

  it("gets the key with ssh, trusts nothing, and leaves no file behind", async () => {
    const { trust, zliKnownHosts, files } = await noKeyscanFixture({ keyscanError: UNREADABLE, saved });
    expect((await trust.scan("devbox")).keys).toEqual([{ type: "ssh-ed25519", fingerprint: fingerprintOf(KEY) }]);
    expect(existsSync(zliKnownHosts)).toBe(false);
    expect(files).toHaveLength(1);
    expect(files[0]).not.toBe(zliKnownHosts);
    expect(existsSync(files[0] ?? "")).toBe(false);
  });

  it("offers the server no key, no agent and nothing from the person's config", async () => {
    const { trust, reads } = await noKeyscanFixture({ keyscanError: UNREADABLE, saved });
    await trust.scan("devbox");
    const args = reads()[0]?.args ?? [];
    expect(args.slice(0, 2)).toEqual(["-F", "none"]);
    expect(args).toEqual(
      expect.arrayContaining(["PreferredAuthentications=none", "PubkeyAuthentication=no", "IdentityAgent=none"]),
    );
    // ssh keeps the first value it is given for an option.
    expect(args.find((arg) => arg.startsWith("StrictHostKeyChecking="))).toBe("StrictHostKeyChecking=accept-new");
    expect(args.slice(-5)).toEqual(["-p", "2222", "--", "devbox.lab", "exit"]);
  });

  it("pins the key of a sandbox under its alias", async () => {
    const { trust, zliKnownHosts } = await noKeyscanFixture({ keyscanError: UNREADABLE, saved });
    await trust.pin("zli-sandbox", { hostName: "127.0.0.1", port: 50_000 });
    expect(await readFile(zliKnownHosts, "utf8")).toBe(`zli-sandbox ssh-ed25519 ${KEY}\n`);
  });

  it("still refuses a fingerprint the host does not offer", async () => {
    const { trust, zliKnownHosts } = await noKeyscanFixture({ keyscanError: UNREADABLE, saved });
    await expect(trust.trust({ host: "devbox", fingerprint: fingerprintOf(OTHER_KEY) })).rejects.toThrow(
      /Nothing was trusted/u,
    );
    expect(existsSync(zliKnownHosts)).toBe(false);
  });

  it("says why when ssh cannot read the key either", async () => {
    const { trust, files } = await noKeyscanFixture({
      keyscanError: UNREADABLE,
      sshError: "Unable to negotiate with 1.2.3.4 port 2222: no matching key exchange method found.\n",
    });
    await expect(trust.scan("devbox")).rejects.toThrow(/did not offer a key.*no matching key exchange method/su);
    expect(existsSync(files[0] ?? "")).toBe(false);
  });

  it("does not wait on ssh as well when no SSH server answered", async () => {
    const { trust, reads } = await noKeyscanFixture({ keyscanError: "" });
    await expect(trust.scan("devbox")).rejects.toThrow("The host did not offer a key. Check that it is running SSH.");
    expect(reads()).toHaveLength(0);
  });
});
