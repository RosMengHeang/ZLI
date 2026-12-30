import { createHash } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import type { MachineProblem } from "@zli-v2/contracts";

/**
 * Installs ZLI on a remote POSIX host (Linux or macOS) over the same locked-down SSH connection it uses for
 * everything else. Two fixed scripts run there through `sh -s`, read from stdin: one that only looks, and one
 * that installs. The only values put into them are checked here first: a version made of hex digits, SHA-256
 * digests, and a Node path of plain characters. Everything lands in ~/.zli under the person's own user, with no
 * root, no sudo, and no download on the host: the files come from this computer, and the host checks their
 * SHA-256 before using them. The one exception is a cloud sandbox without a new enough Node.js: a third fixed
 * script downloads the official build there and checks it against the SHA-256 pinned below.
 */

export type HostPlatform = "linux" | "darwin";
export type HostArch = "x64" | "arm64";
export type HostTarget = `${HostPlatform}-${HostArch}`;

/** The lowest Node.js major ZLI's host file runs on, as built for (esbuild target node24). */
export const MIN_NODE_MAJOR = 24;

/** The Node.js ZLI puts on a cloud sandbox that has none it can run on. Digests from nodejs.org's SHASUMS256.txt. */
export const SANDBOX_NODE = {
  version: "24.24.0",
  sha256: {
    x64: "dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937",
    arm64: "b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8",
  },
} as const satisfies { version: string; sha256: Record<HostArch, string> };

export type NodeCandidate = { path: string; version: string };

export type HostProbe = {
  os: string;
  machine: string;
  platform?: HostPlatform | undefined;
  arch: HostArch | undefined;
  nodes: NodeCandidate[];
  /** The version of ZLI's host files installed there, if any. */
  installed: string | undefined;
  /** What ZLI's own launcher there says about its runtime, as it printed it. */
  runtime?: string | undefined;
  /** The host's C library is musl, as on Alpine. ZLI's Linux terminal add-on needs glibc. */
  musl?: boolean;
};

/** The files to install on one kind of host, and the version they make up. */
export type HostPackage = {
  platform?: HostPlatform;
  arch: HostArch;
  version: string;
  hostJs: Buffer;
  addon: Buffer;
};

/** What a host needs before ZLI can connect: nothing, a first install, or newer files. */
export type HostPlan =
  | { state: "current" }
  | {
      state: "missing" | "outdated";
      /** Undefined on a cloud sandbox without a new enough Node.js, where ZLI installs one first. */
      node: NodeCandidate | undefined;
      /** Every Node.js found. Agents installed with npm sit next to the one that installed them. */
      nodes?: readonly NodeCandidate[];
      pkg: HostPackage;
    };

/** Part of the package's version, so a launcher that changed reaches hosts that already have ZLI. */
const LAUNCHER_FORMAT = "launcher-2";

const PROBE_START = "zli-probe-v1";
const PROBE_END = "zli-probe-end";

/**
 * Looks, changes nothing: the operating system, the processor, every Node.js it can find, which version of ZLI is
 * installed, and whether its runtime runs, which saves a second SSH sign-in for the same answer. Non-interactive SSH shells often lack the PATH that Homebrew, nvm, Volta, fnm, asdf, and mise add
 * in shell profiles, so their usual folders are checked too.
 */
export const PROBE_SCRIPT = `set +e
echo
echo ${PROBE_START}
echo "os $(uname -s 2>/dev/null)"
echo "machine $(uname -m 2>/dev/null)"
case "$(getconf GNU_LIBC_VERSION 2>/dev/null)" in
  glibc*) ;;
  *) for loader in /lib/ld-musl-*; do [ -e "$loader" ] && echo "libc musl"; done ;;
esac
for candidate in "$(command -v node 2>/dev/null)" \\
  "$HOME"/.zli/node/*/bin/node \\
  "$HOME"/.nvm/versions/node/*/bin/node \\
  "$HOME/.volta/bin/node" \\
  "$HOME"/.local/share/fnm/node-versions/*/installation/bin/node \\
  "$HOME"/.fnm/node-versions/*/installation/bin/node \\
  "$HOME"/.asdf/installs/nodejs/*/bin/node \\
  "$HOME"/.local/share/mise/installs/node/*/bin/node \\
  "$HOME"/n/bin/node /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node; do
  case "$candidate" in /*) ;; *) continue ;; esac
  [ -x "$candidate" ] || continue
  version="$("$candidate" -p process.versions.node </dev/null 2>/dev/null)" || continue
  echo "node $version $candidate"
done
if [ -r "$HOME/.zli/host/installed" ]; then echo "installed $(head -c 64 "$HOME/.zli/host/installed")"; fi
if [ -x "$HOME/.zli/bin/zli-remote" ]; then echo "runtime $("$HOME/.zli/bin/zli-remote" status </dev/null 2>/dev/null | tail -n 1)"; fi
echo ${PROBE_END}
`;

/** Reads the probe's lines. Undefined when they are missing, so a login banner or a broken shell is caught. */
export function parseProbe(stdout: string): HostProbe | undefined {
  const lines = stdout.split(/\r?\n/u);
  const start = lines.indexOf(PROBE_START);
  const end = lines.indexOf(PROBE_END, start + 1);
  if (start < 0 || end < 0) return undefined;
  const probe: HostProbe = {
    os: "",
    machine: "",
    platform: undefined,
    arch: undefined,
    nodes: [],
    installed: undefined,
  };
  for (const line of lines.slice(start + 1, end)) {
    const space = line.indexOf(" ");
    const key = space < 0 ? line : line.slice(0, space);
    const value = space < 0 ? "" : line.slice(space + 1).trim();
    if (key === "os") probe.os = value.slice(0, 40);
    else if (key === "machine") probe.machine = value.slice(0, 40);
    else if (key === "libc" && value === "musl") probe.musl = true;
    else if (key === "installed" && HOST_VERSION.test(value)) probe.installed = value;
    else if (key === "runtime") probe.runtime = value.slice(0, 1_000);
    else if (key === "node") {
      const gap = value.indexOf(" ");
      const version = value.slice(0, gap);
      const path = value.slice(gap + 1);
      const seen = probe.nodes.some((node) => node.path === path);
      if (gap > 0 && !seen && NODE_VERSION.test(version) && NODE_PATH.test(path)) probe.nodes.push({ version, path });
    }
  }
  probe.platform = platformOf(probe.os);
  probe.arch = probe.platform ? archOf(probe.machine) : undefined;
  return probe;
}

const HOST_VERSION = /^[0-9a-f]{16}$/u;
const NODE_VERSION = /^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,4}$/u;
/** Absolute, and only characters that need no quoting, so it can sit inside single quotes in the launcher. */
const NODE_PATH = /^\/[A-Za-z0-9._+@/-]{1,400}$/u;

function platformOf(os: string): HostPlatform | undefined {
  if (os === "Linux") return "linux";
  if (os === "Darwin") return "darwin";
  return undefined;
}

function archOf(machine: string): HostArch | undefined {
  if (machine === "x86_64" || machine === "amd64") return "x64";
  if (machine === "aarch64" || machine === "arm64") return "arm64";
  return undefined;
}

function targetOf(probe: HostProbe): HostTarget | undefined {
  const platform = probe.platform ?? platformOf(probe.os);
  if (!platform || !probe.arch) return undefined;
  return `${platform}-${probe.arch}`;
}

function normalizeAvailable(available: readonly (HostTarget | HostArch)[]): Set<HostTarget> {
  const result = new Set<HostTarget>();
  for (const item of available) {
    if (item === "x64" || item === "arm64") result.add(`linux-${item}`);
    else result.add(item);
  }
  return result;
}

/** The newest Node.js ZLI can run on, preferring the one on PATH when it is as new. */
export function pickNode(nodes: readonly NodeCandidate[]): NodeCandidate | undefined {
  let best: NodeCandidate | undefined;
  for (const node of nodes) {
    if (major(node.version) < MIN_NODE_MAJOR) continue;
    if (!best || compareVersions(node.version, best.version) > 0) best = node;
  }
  return best;
}

function major(version: string): number {
  return Number(version.split(".")[0]);
}

function compareVersions(left: string, right: string): number {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let index = 0; index < 3; index++) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/** Why ZLI cannot install itself on this host, or undefined when it can. */
export function probeProblem(
  probe: HostProbe,
  available: readonly (HostTarget | HostArch)[],
): MachineProblem | undefined {
  const target = targetOf(probe);
  if (!target) {
    const reported = [probe.os, probe.machine].filter(Boolean).join(" ") || "an unknown system";
    return {
      code: "unsupported-host",
      message: `ZLI installs itself over SSH on Linux and macOS hosts with x64 or ARM64 processors. This host reports ${reported}.`,
    };
  }
  // A host ZLI is already on keeps working as it did: chats run there, only terminals cannot start.
  if (probe.musl && !probe.installed) {
    return {
      code: "unsupported-host",
      message:
        "This host uses musl instead of glibc, as Alpine Linux does, and ZLI's terminal add-on needs glibc. Use a host with glibc, such as Debian, Ubuntu, or Fedora.",
    };
  }
  const availableSet = normalizeAvailable(available);
  if (!availableSet.has(target)) {
    const archLabel = probe.arch === "arm64" ? "ARM64" : "x64";
    if (target.startsWith("darwin-")) {
      return {
        code: "unsupported-host",
        message: `This copy of ZLI does not bundle a macOS ${archLabel} SSH terminal add-on. To connect to a Mac running ZLI, use ZLI-to-ZLI desktop sharing in Settings > Machines, or set up the macOS host add-on yourself.`,
      };
    }
    return {
      code: "unsupported-host",
      message: `This copy of ZLI has no terminal add-on for Linux ${archLabel} hosts. Use a release build of ZLI, or set up the host yourself.`,
    };
  }
  if (!pickNode(probe.nodes)) {
    const newest = [...probe.nodes].sort((a, b) => compareVersions(b.version, a.version))[0];
    const installHint = target.startsWith("darwin-")
      ? `brew install node@${MIN_NODE_MAJOR} or nvm install ${MIN_NODE_MAJOR}`
      : `nvm install ${MIN_NODE_MAJOR}`;
    return {
      code: "needs-node",
      message: newest
        ? `The host has Node.js ${newest.version}, and ZLI needs ${MIN_NODE_MAJOR} or newer. Install Node.js ${MIN_NODE_MAJOR} on the host, for example with \`${installHint}\`, then connect again.`
        : `ZLI found no Node.js on the host. Install Node.js ${MIN_NODE_MAJOR} there, for example with \`${installHint}\`, then connect again.`,
    };
  }
  return undefined;
}

/**
 * What to do on this host, given what the probe saw and the files this copy of ZLI carries. `installsNode` is for
 * cloud sandboxes, where ZLI may add a Node.js of its own.
 */
export function planHost(probe: HostProbe, pkg: HostPackage, installsNode = false): HostPlan {
  // A launcher that prints nothing cannot start: its Node.js or the file itself is gone, so it is written again.
  if (probe.installed === pkg.version && probe.runtime) return { state: "current" };
  const node = pickNode(probe.nodes);
  if (!node && !installsNode) throw new Error("The host has no Node.js ZLI can run on.");
  return { state: probe.installed ? "outdated" : "missing", node, nodes: probe.nodes, pkg };
}

/** Reads the host file and one add-on from the desktop's build. Undefined when this build lacks the add-on. */
export async function loadHostPackage(
  hostDir: string,
  arch: HostArch,
  platform: HostPlatform = "linux",
): Promise<HostPackage | undefined> {
  let addon: Buffer;
  try {
    addon = await readFile(join(hostDir, `${platform}-${arch}`, "pty.node"));
  } catch {
    return undefined;
  }
  const hostJs = await readFile(join(hostDir, "zli-host.js"));
  const version = createHash("sha256").update(hostJs).update(addon).update(LAUNCHER_FORMAT).digest("hex").slice(0, 16);
  return { platform, arch, version, hostJs, addon };
}

const ALL_TARGETS: readonly HostTarget[] = ["linux-x64", "linux-arm64", "darwin-arm64", "darwin-x64"];

/** The host platform/architecture add-ons this build carries. */
export async function availableTargets(hostDir: string): Promise<HostTarget[]> {
  const found: HostTarget[] = [];
  for (const target of ALL_TARGETS) {
    if (
      await access(join(hostDir, target, "pty.node")).then(
        () => true,
        () => false,
      )
    ) {
      found.push(target);
    }
  }
  return found;
}

/** Linux add-on architectures this build carries (kept for existing callers). */
export async function availableArches(hostDir: string): Promise<HostArch[]> {
  const targets = await availableTargets(hostDir);
  return targets.filter((t): t is `linux-${HostArch}` => t.startsWith("linux-")).map((t) => t.slice(6) as HostArch);
}

const INSTALL_OK = "zli-install-ok";
const INSTALL_ERROR = "zli-install-error";
const NODE_OK = "zli-node-ok";

/**
 * Downloads the pinned Node.js build from nodejs.org into ~/.zli/node on a Linux sandbox and checks its SHA-256
 * before unpacking it. The Node.js that came with the image stays as it is.
 */
export function installNodeScript(arch: HostArch): string {
  const name = `node-v${SANDBOX_NODE.version}-linux-${arch}`;
  return `set -eu
umask 077
root="$HOME/.zli/node"
incoming="$root/.incoming-$$"
archive="$incoming/node.tar.gz"
url='https://nodejs.org/dist/v${SANDBOX_NODE.version}/${name}.tar.gz'
fail() { echo "${INSTALL_ERROR} $1"; rm -rf "$incoming"; exit 1; }
mkdir -p "$incoming" || fail "Could not create $root."
command -v tar >/dev/null 2>&1 || fail "The sandbox has no tar to unpack Node.js with."
if command -v curl >/dev/null 2>&1; then why="$(curl -fsSL --retry 2 --connect-timeout 20 -o "$archive" "$url" </dev/null 2>&1)" || fail "Could not download Node.js from nodejs.org. $(printf '%s' "$why" | tail -n 1)"
elif command -v wget >/dev/null 2>&1; then why="$(wget -nv -O "$archive" "$url" </dev/null 2>&1)" || fail "Could not download Node.js from nodejs.org. $(printf '%s' "$why" | tail -n 1)"
else fail "The sandbox has neither curl nor wget to download Node.js with."; fi
if command -v sha256sum >/dev/null 2>&1; then digest="$(sha256sum "$archive")"
elif command -v shasum >/dev/null 2>&1; then digest="$(shasum -a 256 "$archive")"
else fail "The sandbox has no sha256sum to check the Node.js download with."; fi
[ "\${digest%% *}" = '${SANDBOX_NODE.sha256[arch]}' ] || fail "The Node.js download does not match its published SHA-256."
tar -xzf "$archive" -C "$incoming" || fail "Could not unpack Node.js. The disk may be full."
"$incoming/${name}/bin/node" -p process.versions.node </dev/null >/dev/null 2>&1 || fail "Node.js ${SANDBOX_NODE.version} does not run on this system."
rm -rf "$root/${name}"
mv "$incoming/${name}" "$root/${name}" || fail "Could not move Node.js into place."
rm -rf "$incoming"
echo "${NODE_OK} $root/${name}/bin/node"
`;
}

/** The Node.js the script above installed, or the reason it gave for stopping. */
export function nodeInstallResult(
  code: number | null,
  stdout: string,
): { ok: true; node: NodeCandidate } | { ok: false; reason: string | undefined } {
  const lines = stdout.split(/\r?\n/u);
  const path = lines.find((line) => line.startsWith(`${NODE_OK} `))?.slice(NODE_OK.length + 1);
  if (code === 0 && path && NODE_PATH.test(path)) {
    return { ok: true, node: { path, version: SANDBOX_NODE.version } };
  }
  return { ok: false, reason: reportedError(lines) };
}

function reportedError(lines: readonly string[]): string | undefined {
  return lines
    .find((line) => line.startsWith(`${INSTALL_ERROR} `))
    ?.slice(INSTALL_ERROR.length + 1)
    .slice(0, 400);
}

/**
 * Unpacks the two files into a new folder, checks each against its SHA-256 from this computer, runs the host file
 * once with the chosen Node, then moves the folder into place and writes the launcher. Uses Node.js itself to
 * decode base64+gzip so the script works identically on GNU Linux and BSD macOS. A failure at any step removes
 * the new folder and leaves the installed version as it was. The last three versions and any that still runs stay, so a runtime started
 * from an older one can still start its terminal daemon.
 */
export function installScript(pkg: HostPackage, node: NodeCandidate, others: readonly NodeCandidate[] = []): string {
  if (!HOST_VERSION.test(pkg.version)) throw new Error("Host package version is malformed.");
  if (!NODE_PATH.test(node.path)) throw new Error("Node path is not safe to write into the launcher.");
  const nodeDir = directoryOf(node.path);
  const otherDirs = [...new Set(others.filter((other) => NODE_PATH.test(other.path)).map((o) => directoryOf(o.path)))]
    .filter((dir) => dir !== nodeDir)
    .map((dir) => `:'${dir}'`)
    .join("");
  const hostDigest = sha256(pkg.hostJs);
  const addonDigest = sha256(pkg.addon);
  const launcher = [
    "#!/bin/sh",
    "# Written by ZLI. Runs ZLI's host file with the Node.js found when it was installed; npm's global",
    "# commands sit next to that Node.js, so agents installed with npm are found too.",
    `PATH='${nodeDir}':"$PATH"${otherDirs}`,
    "export PATH",
    "# Secrets saved for the projects here. Agents get them as environment variables.",
    'for file in "$HOME"/.zli/env.d/*.env; do if [ -r "$file" ]; then set -a; . "$file"; set +a; fi; done',
    `exec '${node.path}' "$HOME/.zli/host/${pkg.version}/zli-host.js" "$@"`,
  ].join("\n");
  return `set -eu
umask 077
version='${pkg.version}'
node='${node.path}'
root="$HOME/.zli"
incoming="$root/host/.incoming-$version-$$"
fail() { echo "${INSTALL_ERROR} $1"; rm -rf "$incoming"; exit 1; }
unpack() { "$node" -e 'const fs=require("fs"),zlib=require("zlib");fs.writeFileSync(process.argv[1],zlib.gunzipSync(Buffer.from(fs.readFileSync(0,"utf8"),"base64")));' "$1"; }
mkdir -p "$root/bin" "$root/host" || fail "Could not create $root on the host."
chmod 700 "$root" "$root/bin" "$root/host"
rm -rf "$incoming"
mkdir -p "$incoming/build/Release" || fail "Could not create a folder in $root/host."
unpack "$incoming/zli-host.js" <<'ZLI_HOST_JS' || fail "Could not unpack zli-host.js."
${base64Lines(gzipSync(pkg.hostJs, { level: 9 }))}
ZLI_HOST_JS
unpack "$incoming/build/Release/pty.node" <<'ZLI_PTY_NODE' || fail "Could not unpack the terminal add-on."
${base64Lines(gzipSync(pkg.addon, { level: 9 }))}
ZLI_PTY_NODE
digest() { "$node" -e 'process.stdout.write(require("crypto").createHash("sha256").update(require("fs").readFileSync(process.argv[1])).digest("hex"))' "$1" </dev/null; }
[ "$(digest "$incoming/zli-host.js")" = '${hostDigest}' ] || fail "zli-host.js does not match the copy on this computer."
[ "$(digest "$incoming/build/Release/pty.node")" = '${addonDigest}' ] || fail "The terminal add-on does not match the copy on this computer."
"$node" "$incoming/zli-host.js" status </dev/null >/dev/null 2>&1 || fail "zli-host.js did not run with $node."
rm -rf "$root/host/$version"
mv "$incoming" "$root/host/$version" || fail "Could not move the new files into place."
cat > "$root/bin/zli-remote.tmp" <<'ZLI_LAUNCHER'
${launcher}
ZLI_LAUNCHER
chmod 700 "$root/bin/zli-remote.tmp"
mv "$root/bin/zli-remote.tmp" "$root/bin/zli-remote" || fail "Could not write the launcher."
printf '%s\\n' "$version" > "$root/host/installed.tmp"
mv "$root/host/installed.tmp" "$root/host/installed"
kept=0
for old in $(ls -1t "$root/host"); do
  case "$old" in *[!0-9a-f]*) continue ;; esac
  [ "\${#old}" -eq 16 ] || continue
  if grep -qs "host/$old/" /proc/[0-9]*/cmdline; then continue; fi
  kept=$((kept + 1))
  [ "$kept" -le 3 ] || rm -rf "$root/host/$old"
done
echo "${INSTALL_OK} $version"
`;
}

/** Whether the install finished, and if not, the reason the host's script gave when it gave one. */
export function installResult(
  code: number | null,
  stdout: string,
  version: string,
): { ok: true } | { ok: false; reason: string | undefined } {
  const lines = stdout.split(/\r?\n/u);
  if (code === 0 && lines.includes(`${INSTALL_OK} ${version}`)) return { ok: true };
  return { ok: false, reason: reportedError(lines) };
}

function directoryOf(path: string): string {
  return path.slice(0, path.lastIndexOf("/")) || "/";
}

function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/** base64 in 76-character lines. The alphabet has no underscore, so no line ends a heredoc. */
function base64Lines(data: Buffer): string {
  return (
    data
      .toString("base64")
      .match(/.{1,76}/gu)
      ?.join("\n") ?? ""
  );
}
