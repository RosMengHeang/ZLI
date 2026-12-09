import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  availableArches,
  type HostPackage,
  installResult,
  installScript,
  loadHostPackage,
  PROBE_SCRIPT,
  parseProbe,
  pickNode,
  planHost,
  probeProblem,
} from "./hostSetup.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function probeOutput(lines: string[]): string {
  return ["Welcome to devbox!", "zli-probe-v1", ...lines, "zli-probe-end", ""].join("\n");
}

const PKG: HostPackage = {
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
      arch: "arm64",
      installed: "0123456789abcdef",
      nodes: [
        { version: "24.2.0", path: "/home/me/.nvm/versions/node/v24.2.0/bin/node" },
        { version: "22.1.0", path: "/usr/bin/node" },
      ],
    });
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
  const linux = { os: "Linux", machine: "x86_64", arch: "x64" as const, installed: undefined };

  it("names the old Node.js it found", () => {
    expect(probeProblem({ ...linux, nodes: [{ version: "20.1.0", path: "/usr/bin/node" }] }, ["x64"])).toMatchObject({
      code: "needs-node",
      message: expect.stringContaining("Node.js 20.1.0"),
    });
    expect(probeProblem({ ...linux, nodes: [] }, ["x64"])?.message).toContain("found no Node.js");
  });

  it("refuses hosts that are not Linux x64 or ARM64", () => {
    expect(
      probeProblem({ os: "Darwin", machine: "arm64", arch: undefined, nodes: [], installed: undefined }, ["x64"]),
    ).toMatchObject({ code: "unsupported-host", message: expect.stringContaining("Darwin arm64") });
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
  const probe = { os: "Linux", machine: "x86_64", arch: "x64" as const, nodes: [node] };

  it("installs, updates, or leaves the host alone by version", () => {
    expect(planHost({ ...probe, installed: undefined }, PKG)).toMatchObject({ state: "missing", node });
    expect(planHost({ ...probe, installed: "ffffffffffffffff" }, PKG)).toMatchObject({ state: "outdated" });
    expect(planHost({ ...probe, installed: PKG.version }, PKG)).toEqual({ state: "current" });
  });
});

describe("installScript", () => {
  const node = { version: "24.0.0", path: "/home/me/.nvm/versions/node/v24.0.0/bin/node" };

  it("checks each file's SHA-256 before moving it into place, and never uses root", () => {
    const script = installScript(PKG, node);
    const checks = script.indexOf("does not match the copy on this computer");
    expect(checks).toBeGreaterThan(0);
    expect(checks).toBeLessThan(script.indexOf('mv "$incoming"'));
    expect(script).toContain("umask 077");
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
  it("reads the add-ons this build carries and versions the files by their content", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zli-host-package-"));
    dirs.push(dir);
    await writeFile(join(dir, "zli-host.js"), "host");
    await mkdir(join(dir, "linux-x64"));
    await writeFile(join(dir, "linux-x64", "pty.node"), "addon");
    expect(await availableArches(dir)).toEqual(["x64"]);
    expect(await loadHostPackage(dir, "arm64")).toBeUndefined();
    const first = await loadHostPackage(dir, "x64");
    expect(first?.version).toMatch(/^[0-9a-f]{16}$/u);
    await writeFile(join(dir, "zli-host.js"), "host, changed");
    expect((await loadHostPackage(dir, "x64"))?.version).not.toBe(first?.version);
  });
});
