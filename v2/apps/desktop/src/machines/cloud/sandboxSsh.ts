import { randomBytes } from "node:crypto";

import { installNodeScript } from "../hostSetup.js";

/** The sandbox's own SSH server, on its loopback address. */
export const SANDBOX_SSHD_PORT = 22_122;
/** Where the relay below takes WebSocket connections, for a provider that only publishes web ports. */
export const SANDBOX_RELAY_PORT = 22_180;

const READY = "zli-ssh-ready";
const FAILED = "zli-ssh-error";
const WORKING = "zli-ssh-working";
const PUBLIC_KEY = /^ssh-ed25519 [A-Za-z0-9+/]+={0,2}(?: [A-Za-z0-9@._-]{1,100})?$/u;
/** Each round waits up to 40 seconds in the sandbox, so installing gets about five minutes. */
const MAX_ROUNDS = 8;

/**
 * Starts an SSH server in a sandbox whose provider can run commands there but has no SSH of its own, and returns
 * the user to sign in as. The server listens only inside the sandbox and accepts only ZLI's key. Running it again
 * changes nothing that already works. `run` runs a shell script there and returns what it printed.
 */
export async function startSandboxSsh(
  run: (script: string) => Promise<string>,
  options: { publicKey: string; relay: boolean },
): Promise<string> {
  const script = startScript(sandboxSshScript(options), randomBytes(6).toString("hex"));
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const output = await run(script);
    const user = new RegExp(`${READY} ([A-Za-z_][A-Za-z0-9_.-]{0,31})`, "u").exec(output)?.[1];
    if (user) return user;
    const reason = new RegExp(`${FAILED} ([^\\n"\\\\]{1,300})`, "u").exec(output)?.[1];
    if (reason) throw new Error(reason.trim());
    if (!output.includes(WORKING)) break;
  }
  throw new Error("ZLI could not start an SSH server in this sandbox.");
}

/** Leaves the work running when the provider's call ends, and waits for its result a while. */
function startScript(work: string, id: string): string {
  return `umask 077
HOME="\${HOME:-$(cd ~ && pwd)}"
export HOME
dir="$HOME/.zli/ssh"
mkdir -p "$dir" || { echo "${FAILED} The sandbox's home folder cannot be written."; exit 0; }
file="$dir/setup-${id}"
if [ ! -e "$file.sh" ]; then
  printf %s '${Buffer.from(work).toString("base64")}' | base64 -d > "$file.sh"
  nohup sh -c 'sh "$1.sh" > "$1.part" 2> "$1.log"; mv "$1.part" "$1.out"' sh "$file" >/dev/null 2>&1 </dev/null &
fi
waited=0
while [ ! -e "$file.out" ] && [ "$waited" -lt 40 ]; do sleep 1; waited=$((waited + 1)); done
if [ -e "$file.out" ]; then cat "$file.out"; rm -f "$file.sh" "$file.out" "$file.log"; else echo ${WORKING}; fi
`;
}

export function sandboxSshScript({ publicKey, relay }: { publicKey: string; relay: boolean }): string {
  if (!PUBLIC_KEY.test(publicKey)) throw new Error("Refusing to send a key that is not ZLI's ed25519 key.");
  return `set -u
umask 077
dir="$HOME/.zli/ssh"
fail() { echo "${FAILED} $1"; exit 0; }
running() { pid="$(cat "$1" 2>/dev/null)" && [ -n "$pid" ] && tr '\\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | grep -q "$2"; }
root=""
if [ "$(id -u)" != 0 ]; then
  sudo -n true 2>/dev/null || fail "This sandbox gives ZLI no root access, which its SSH server needs."
  root="sudo -n"
fi
find_sshd() { for path in /usr/sbin/sshd /usr/local/sbin/sshd /sbin/sshd /usr/bin/sshd; do [ -x "$path" ] && { echo "$path"; return; }; done; }
sshd="$(find_sshd)"
if [ -z "$sshd" ]; then
  if command -v apt-get >/dev/null 2>&1; then
    $root apt-get update >&2 </dev/null
    $root env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends openssh-server >&2 </dev/null
  elif command -v dnf >/dev/null 2>&1; then $root dnf install -y openssh-server >&2 </dev/null
  elif command -v apk >/dev/null 2>&1; then $root apk add --no-cache openssh >&2 </dev/null
  fi
  sshd="$(find_sshd)"
  [ -n "$sshd" ] || fail "ZLI could not install an SSH server in this sandbox. Check its network access."
fi
touch "$dir/authorized_keys"
grep -qxF '${publicKey}' "$dir/authorized_keys" || printf '%s\\n' '${publicKey}' >> "$dir/authorized_keys"
[ -s "$dir/host_ed25519" ] || ssh-keygen -q -t ed25519 -N "" -f "$dir/host_ed25519" </dev/null || fail "ZLI could not make an SSH host key in this sandbox."
cat > "$dir/sshd_config" <<CONFIG
ListenAddress 127.0.0.1:${SANDBOX_SSHD_PORT}
HostKey $dir/host_ed25519
PidFile $dir/sshd.pid
AuthorizedKeysFile $dir/authorized_keys
AllowUsers $(id -un)
AuthenticationMethods publickey
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
StrictModes no
UsePAM yes
Subsystem sftp internal-sftp
CONFIG
if ! running "$dir/sshd.pid" sshd; then
  $root mkdir -p /run/sshd
  $root rm -f "$dir/sshd.pid"
  why="$($root "$sshd" -t -f "$dir/sshd_config" 2>&1 </dev/null)" || fail "The SSH server did not start in this sandbox: $(printf %s "$why" | tr '"\\\\' "''" | tail -n 1)"
  $root "$sshd" -f "$dir/sshd_config" >&2 </dev/null || fail "The SSH server did not start in this sandbox."
  $root chmod a+r "$dir/sshd.pid" 2>/dev/null
fi
${relay ? RELAY_SETUP : ""}echo "${READY} $(id -un)"
`;
}

/**
 * Passes WebSocket connections on to the SSH server. Plain Node.js, since a new sandbox has none of ZLI's files
 * yet. It checks nothing itself: whoever reaches it still meets an SSH server that knows one key.
 */
export const RELAY_SOURCE = `const http = require("node:http"), net = require("node:net"), crypto = require("node:crypto");
const [port, sshPort] = process.argv.slice(2).map(Number);
const frame = (op, data) => {
  const n = data.length;
  const head = Buffer.alloc(n < 126 ? 2 : n < 65536 ? 4 : 10);
  head[0] = 128 | op;
  if (n < 126) head[1] = n;
  else if (n < 65536) { head[1] = 126; head.writeUInt16BE(n, 2); }
  else { head[1] = 127; head.writeBigUInt64BE(BigInt(n), 2); }
  return Buffer.concat([head, data]);
};
const server = http.createServer((request, response) => response.end());
server.on("upgrade", (request, web, head) => {
  const key = request.headers["sec-websocket-key"];
  if (!key) return web.destroy();
  const accept = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  web.write("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: " + accept + "\\r\\n\\r\\n");
  web.setNoDelay(true);
  web.setTimeout(0);
  const ssh = net.connect(sshPort, "127.0.0.1");
  ssh.setNoDelay(true);
  let rest = head;
  const read = () => {
    for (;;) {
      if (rest.length < 2) return;
      const op = rest[0] & 15, mask = rest[1] & 128 ? 4 : 0;
      let size = rest[1] & 127, at = 2;
      if (size === 126) { if (rest.length < 4) return; size = rest.readUInt16BE(2); at = 4; }
      else if (size === 127) { if (rest.length < 10) return; size = Number(rest.readBigUInt64BE(2)); at = 10; }
      if (size > 16777216) return web.destroy();
      if (rest.length < at + mask + size) return;
      const data = Buffer.from(rest.subarray(at + mask, at + mask + size));
      for (let i = 0; mask && i < size; i++) data[i] ^= rest[at + (i & 3)];
      rest = rest.subarray(at + mask + size);
      if (op === 8) { web.end(frame(8, Buffer.alloc(0))); ssh.end(); return; }
      if (op === 9) web.write(frame(10, data));
      else if (op < 3 && !ssh.write(data)) { web.pause(); ssh.once("drain", () => web.resume()); }
    }
  };
  web.on("data", (chunk) => { rest = rest.length ? Buffer.concat([rest, chunk]) : chunk; read(); });
  ssh.on("data", (chunk) => { if (!web.write(frame(2, chunk))) { ssh.pause(); web.once("drain", () => ssh.resume()); } });
  ssh.on("error", () => web.destroy());
  web.on("error", () => ssh.destroy());
  ssh.on("close", () => web.end());
  web.on("close", () => ssh.destroy());
  read();
});
server.listen(port);
`;

const RELAY_SETUP = `if ! running "$dir/relay.pid" ssh-relay; then
  usable() { [ -x "$1" ] && "$1" -e 'process.exit(+process.versions.node.split(".")[0] >= 18 ? 0 : 1)' 2>/dev/null; }
  node="$(command -v node 2>/dev/null)"
  usable "$node" || for path in "$HOME"/.zli/node/*/bin/node; do node="$path"; done
  if ! usable "$node"; then
    case "$(uname -m)" in
      aarch64|arm64) sh >&2 <<'NODE_ARM64'
${installNodeScript("arm64")}NODE_ARM64
      ;;
      *) sh >&2 <<'NODE_X64'
${installNodeScript("x64")}NODE_X64
      ;;
    esac
    for path in "$HOME"/.zli/node/*/bin/node; do node="$path"; done
    usable "$node" || fail "ZLI could not install Node.js in this sandbox. Check its network access."
  fi
  printf %s '${Buffer.from(RELAY_SOURCE).toString("base64")}' | base64 -d > "$dir/ssh-relay.cjs"
  nohup "$node" "$dir/ssh-relay.cjs" ${SANDBOX_RELAY_PORT} ${SANDBOX_SSHD_PORT} >/dev/null 2>&1 </dev/null &
  echo $! > "$dir/relay.pid"
  sleep 1
  running "$dir/relay.pid" ssh-relay || fail "The connection to this sandbox's SSH server did not start."
fi
`;
