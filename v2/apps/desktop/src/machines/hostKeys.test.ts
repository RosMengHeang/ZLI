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
