import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  availableArches,
  availableTargets,
  type HostPackage,
  installNodeScript,
  installResult,
  installScript,
  loadHostPackage,
  nodeInstallResult,
  PROBE_SCRIPT,
  parseProbe,
  pickNode,
  planHost,
  probeProblem,
  SANDBOX_NODE,
} from "./hostSetup.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function probeOutput(lines: string[]): string {
  return ["Welcome to devbox!", "zli-probe-v1", ...lines, "zli-probe-end", ""].join("\n");
}

const PKG: HostPackage = {
  platform: "linux",
  arch: "x64",
  version: "0123456789abcdef",
  hostJs: Buffer.from("console.log(1)"),
  addon: Buffer.from("pty"),
};

describe("parseProbe", () => {
  it("reads the host past a login banner and drops lines it cannot trust", () => {
    const probe = parseProbe(
      probeOutput([
        "os Linux",
        "machine aarch64",
        "node 24.2.0 /home/me/.nvm/versions/node/v24.2.0/bin/node",
        "node 24.2.0 /home/me/.nvm/versions/node/v24.2.0/bin/node",
        "node 22.1.0 /usr/bin/node",
        "node 24.0.0 /home/me/bad'path/node",
        "node 24.0.0 relative/node",
        "installed 0123456789abcdef",
      ]),
    );
    expect(probe).toEqual({
      os: "Linux",
      machine: "aarch64",
      platform: "linux",
      arch: "arm64",
      installed: "0123456789abcdef",
      nodes: [
        { version: "24.2.0", path: "/home/me/.nvm/versions/node/v24.2.0/bin/node" },
        { version: "22.1.0", path: "/usr/bin/node" },
      ],
    });
  });

  it("recognizes macOS (Darwin arm64 and x86_64) hosts including Homebrew Node paths", () => {
    const probe = parseProbe(probeOutput(["os Darwin", "machine arm64", "node 24.5.0 /opt/homebrew/bin/node"]));
    expect(probe).toEqual({
      os: "Darwin",
      machine: "arm64",
      platform: "darwin",
      arch: "arm64",
      installed: undefined,
      nodes: [{ version: "24.5.0", path: "/opt/homebrew/bin/node" }],
    });
    expect(PROBE_SCRIPT).toContain("/opt/homebrew/bin/node");
  });

  it("refuses output without both markers", () => {
    expect(parseProbe("os Linux\nzli-probe-end\n")).toBeUndefined();
    expect(parseProbe("zli-probe-v1\nos Linux\n")).toBeUndefined();
  });

  it("ignores an installed version that is not ZLI's", () => {
    expect(parseProbe(probeOutput(["os Linux", "machine x86_64", "installed ../../etc"]))?.installed).toBeUndefined();
  });

  it("asks the host only to look", () => {
    expect(PROBE_SCRIPT).not.toMatch(/\b(rm|mv|mkdir|chmod|curl|wget|sudo)\b/u);
    // Output goes nowhere but the terminal and /dev/null.
    expect(PROBE_SCRIPT.replaceAll("2>/dev/null", "").replaceAll("</dev/null", "")).not.toContain(">");
  });
});

describe("choosing Node.js", () => {
  it("picks the newest Node.js 24 or later", () => {
    expect(
      pickNode([
        { version: "24.1.0", path: "/a/node" },
        { version: "25.0.0", path: "/b/node" },
        { version: "24.10.0", path: "/c/node" },
        { version: "22.9.0", path: "/d/node" },
      ]),
    ).toEqual({ version: "25.0.0", path: "/b/node" });
    expect(pickNode([{ version: "22.9.0", path: "/d/node" }])).toBeUndefined();
  });
});

describe("probeProblem", () => {
  const linux = {
    os: "Linux",
    machine: "x86_64",
    platform: "linux" as const,
    arch: "x64" as const,
    installed: undefined,
  };
  const macArm = {
    os: "Darwin",
    machine: "arm64",
    platform: "darwin" as const,
    arch: "arm64" as const,
    installed: undefined,
  };

  it("names the old Node.js it found", () => {
    expect(probeProblem({ ...linux, nodes: [{ version: "20.1.0", path: "/usr/bin/node" }] }, ["x64"])).toMatchObject({
      code: "needs-node",
      message: expect.stringContaining("Node.js 20.1.0"),
    });
    expect(probeProblem({ ...linux, nodes: [] }, ["x64"])?.message).toContain("found no Node.js");
  });

  it("refuses unsupported operating systems", () => {
    expect(
      probeProblem(
        { os: "FreeBSD", machine: "amd64", platform: undefined, arch: undefined, nodes: [], installed: undefined },
        ["linux-x64"],
      ),
    ).toMatchObject({ code: "unsupported-host", message: expect.stringContaining("FreeBSD amd64") });
  });

  it("gives a helpful macOS message when the macOS SSH add-on is not bundled, and accepts macOS when present", () => {
    const missing = probeProblem({ ...macArm, nodes: [{ version: "24.5.0", path: "/opt/homebrew/bin/node" }] }, [
      "linux-x64",
      "linux-arm64",
    ]);
    expect(missing).toMatchObject({
      code: "unsupported-host",
      message: expect.stringContaining("ZLI-to-ZLI desktop sharing"),
    });
    expect(
      probeProblem({ ...macArm, nodes: [{ version: "24.5.0", path: "/opt/homebrew/bin/node" }] }, [
        "linux-x64",
        "darwin-arm64",
      ]),
    ).toBeUndefined();
    expect(probeProblem({ ...macArm, nodes: [] }, ["darwin-arm64"])).toMatchObject({
      code: "needs-node",
      message: expect.stringContaining("brew install node@24"),
    });
  });

  it("refuses a first install on a musl host, and leaves a host ZLI is already on alone", () => {
    const nodes = [{ version: "24.1.0", path: "/usr/bin/node" }];
    const alpine = parseProbe(probeOutput(["os Linux", "machine aarch64", "libc musl", "node 24.1.0 /usr/bin/node"]));
    expect(alpine).toMatchObject({ arch: "arm64", musl: true, nodes });
    if (!alpine) return;
    expect(probeProblem(alpine, ["linux-arm64"])).toMatchObject({
      code: "unsupported-host",
      message: expect.stringContaining("musl"),
    });
    expect(probeProblem({ ...alpine, installed: "0123456789abcdef" }, ["linux-arm64"])).toBeUndefined();
  });

  it("says when this build lacks the host's add-on", () => {
    expect(probeProblem({ ...linux, arch: "arm64", nodes: [] }, ["x64"])?.message).toContain("ARM64");
  });

  it("finds nothing wrong on a ready host", () => {
    expect(probeProblem({ ...linux, nodes: [{ version: "24.0.0", path: "/usr/bin/node" }] }, ["x64"])).toBeUndefined();
  });
});

describe("planHost", () => {
  const node = { version: "24.0.0", path: "/usr/bin/node" };
  const probe = { os: "Linux", machine: "x86_64", platform: "linux" as const, arch: "x64" as const, nodes: [node] };

  it("installs, updates, or leaves the host alone by version", () => {
    expect(planHost({ ...probe, installed: undefined }, PKG)).toMatchObject({ state: "missing", node });
    expect(planHost({ ...probe, installed: "ffffffffffffffff" }, PKG)).toMatchObject({ state: "outdated" });
    const runtime = '{"zliRemote":1,"state":"stopped"}';
    expect(planHost({ ...probe, installed: PKG.version, runtime }, PKG)).toEqual({ state: "current" });
    // Its launcher is gone, or the Node.js it names is, so nothing there can start.
    expect(planHost({ ...probe, installed: PKG.version }, PKG)).toMatchObject({ state: "outdated" });
    expect(planHost({ ...probe, installed: PKG.version, runtime: "" }, PKG)).toMatchObject({ state: "outdated" });
  });
});

describe("installScript", () => {
  const node = { version: "24.0.0", path: "/home/me/.nvm/versions/node/v24.0.0/bin/node" };

  it("checks each file's SHA-256 before moving it into place, uses portable Node unpacking, and never uses root", () => {
    const script = installScript(PKG, node);
    const checks = script.indexOf("does not match the copy on this computer");
    expect(checks).toBeGreaterThan(0);
    expect(checks).toBeLessThan(script.indexOf('mv "$incoming"'));
    expect(script).toContain("umask 077");
    expect(script).toContain("zlib.gunzipSync(Buffer.from(");
    expect(script).not.toMatch(/\bsudo\b|\bcurl\b|\bwget\b/u);
    expect(script).toContain(`exec '${node.path}' "$HOME/.zli/host/${PKG.version}/zli-host.js" "$@"`);
    expect(script).toContain("PATH='/home/me/.nvm/versions/node/v24.0.0/bin'");
  });

  it("refuses values that could break out of the script", () => {
    expect(() => installScript(PKG, { ...node, path: "/tmp/x'; rm -rf ~; '" })).toThrow();
    expect(() => installScript({ ...PKG, version: "$(reboot)" }, node)).toThrow();
  });
});

describe("installResult", () => {
  it("needs both a zero exit and the success line for this version", () => {
    expect(installResult(0, "zli-install-ok 0123456789abcdef\n", PKG.version)).toEqual({ ok: true });
    expect(installResult(0, "zli-install-ok ffffffffffffffff\n", PKG.version)).toEqual({
      ok: false,
      reason: undefined,
    });
    expect(installResult(1, "zli-install-error zli-host.js does not match.\n", PKG.version)).toEqual({
      ok: false,
      reason: "zli-host.js does not match.",
    });
  });
});

describe("host package", () => {
  it("reads Linux and macOS add-ons this build carries and versions files by content", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zli-host-package-"));
    dirs.push(dir);
    await writeFile(join(dir, "zli-host.js"), "host");
    await mkdir(join(dir, "linux-x64"));
    await writeFile(join(dir, "linux-x64", "pty.node"), "addon-linux");
    await mkdir(join(dir, "darwin-arm64"));
    await writeFile(join(dir, "darwin-arm64", "pty.node"), "addon-darwin");

    expect(await availableArches(dir)).toEqual(["x64"]);
    expect(await availableTargets(dir)).toEqual(["linux-x64", "darwin-arm64"]);
    expect(await loadHostPackage(dir, "arm64", "linux")).toBeUndefined();

    const first = await loadHostPackage(dir, "x64", "linux");
    const mac = await loadHostPackage(dir, "arm64", "darwin");
    expect(first?.version).toMatch(/^[0-9a-f]{16}$/u);
    expect(mac?.platform).toBe("darwin");
    expect(mac?.version).not.toBe(first?.version);

    await writeFile(join(dir, "zli-host.js"), "host, changed");
    expect((await loadHostPackage(dir, "x64", "linux"))?.version).not.toBe(first?.version);
  });
});

describe("a sandbox image with an older Node.js", () => {
  const nodes = [{ version: "22.22.0", path: "/usr/local/node22/bin/node" }];
  const probe = { os: "Linux", machine: "x86_64", platform: "linux" as const, arch: "x64" as const, nodes };

  it("plans to add Node.js on a cloud sandbox only", () => {
    expect(() => planHost({ ...probe, installed: undefined }, PKG)).toThrow(/no Node\.js/u);
    expect(planHost({ ...probe, installed: undefined }, PKG, true)).toMatchObject({
      state: "missing",
      node: undefined,
    });
  });

  it("downloads the pinned build and checks it before unpacking", () => {
    const script = installNodeScript("arm64");
    expect(script).toContain(`https://nodejs.org/dist/v${SANDBOX_NODE.version}/`);
    const check = script.indexOf(SANDBOX_NODE.sha256.arm64);
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(script.indexOf("tar -xzf"));
    expect(script).toContain("digest%% *");
  });

  it("reads the installed path, or the reason it stopped", () => {
    const path = "/home/me/.zli/node/node-v24/bin/node";
    expect(nodeInstallResult(0, `motd\nzli-node-ok ${path}\n`)).toEqual({
      ok: true,
      node: { path, version: SANDBOX_NODE.version },
    });
    expect(nodeInstallResult(1, "zli-install-error No space.\n")).toEqual({ ok: false, reason: "No space." });
  });

  it("keeps agents installed with the image's own Node.js on the launcher's PATH", () => {
    const script = installScript(PKG, { version: "24.24.0", path: "/home/me/.zli/node/v24/bin/node" }, nodes);
    expect(script).toContain(`PATH='/home/me/.zli/node/v24/bin':"$PATH":'/usr/local/node22/bin'`);
  });
});

it("passes on what the host's launcher says about its runtime", () => {
  const line = '{"zliRemote":1,"state":"stopped"}';
  expect(parseProbe(probeOutput(["os Linux", "machine x86_64", `runtime ${line}`]))?.runtime).toBe(line);
  expect(PROBE_SCRIPT).toContain('.zli/bin/zli-remote" status </dev/null');
});
