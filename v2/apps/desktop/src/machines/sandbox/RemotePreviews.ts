import { connect } from "node:net";

import type { RemotePort, RemotePreviewOpened } from "@zli-v2/contracts";

import { SANDBOX_RELAY_PORT } from "../cloud/sandboxSsh.js";
import type { RunResult, SshChild } from "../sshProcess.js";

/** Longer than the 15 characters Linux keeps of a program's name, so no program is mistaken for ZLI. */
const OWN = "zli-own-listening-socket";

/**
 * Reads who listens where, from `/proc` on Linux and lsof on macOS. Sockets of ZLI's own processes are marked, so
 * they are not offered as apps.
 */
export const PORTS_SCRIPT = `echo zli-ports
if [ -r /proc/net/tcp ]; then
  cat /proc/net/tcp /proc/net/tcp6 2>/dev/null | sed 's/^/tcp /'
  for dir in /proc/[0-9]*; do
    sockets="$(ls -l "$dir/fd" 2>/dev/null | sed -n 's/.*socket:\\[\\([0-9]*\\)\\].*/\\1/p')"
    [ -n "$sockets" ] || continue
    if tr '\\0' ' ' < "$dir/cmdline" 2>/dev/null | grep -q '/\\.zli/host/'; then name='${OWN}'
    else name="$(head -n 1 "$dir/comm" 2>/dev/null)"; fi
    for socket in $sockets; do echo "sock $socket $name"; done
  done
elif command -v lsof >/dev/null 2>&1; then lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null | sed 's/^/lsof /'; fi
echo zli-ports-end
`;

/** Ports of ZLI and of the services' own agents, which are not the person's app. */
const OWN_PORTS = new Set([SANDBOX_RELAY_PORT, 2222, 49_983]);
const FIRST_APP_PORT = 1_024;
const LISTENING = "0A";

export function parsePorts(stdout: string): RemotePort[] | undefined {
  const lines = stdout.split(/\r?\n/u);
  const start = lines.indexOf("zli-ports");
  const end = lines.indexOf("zli-ports-end");
  if (start < 0 || end < start) return undefined;
  const found = new Map<number, string | undefined>();
  const add = (port: number, process?: string) => {
    if (!(port >= FIRST_APP_PORT && port <= 65_535) || OWN_PORTS.has(port)) return;
    found.set(port, process || found.get(port));
  };
  const owners = new Map<string, string>();
  for (const line of lines.slice(start + 1, end)) {
    const [, socket, name] = /^sock (\d+) (.*)$/u.exec(line) ?? [];
    if (socket && name) owners.set(socket, name.slice(0, 60));
  }
  for (const line of lines.slice(start + 1, end)) {
    const [kind, ...parts] = line.trim().split(/\s+/u);
    if (kind === "tcp" && parts[3] === LISTENING) {
      const owner = owners.get(parts[9] ?? "");
      if (owner !== OWN) add(Number.parseInt(parts[1]?.split(":")[1] ?? "", 16), owner);
    } else if (kind === "lsof" && parts.at(-1) === "(LISTEN)") {
      add(Number(/:(\d+)$/u.exec(parts.at(-2) ?? "")?.[1]), parts[0]?.slice(0, 60));
    }
  }
  return [...found].sort(([a], [b]) => a - b).map(([port, process]) => ({ port, ...(process ? { process } : {}) }));
}

export type PreviewMachine = {
  label: string;
  runScript(script: string, timeoutMs: number): Promise<RunResult>;
  /** Starts an SSH connection that only carries one local port to one port over there. */
  forward(localPort: number, remotePort: number): Promise<SshChild>;
};

type Forward = { machineId: string; over: boolean; child?: SshChild; url: Promise<string> };

/** Brings a port of a machine to this computer over SSH, so its app opens here without being made public. */
export class RemotePreviews {
  readonly #forwards = new Map<string, Forward>();

  constructor(
    private readonly deps: {
      machine(machineId: string): PreviewMachine | undefined;
      freePort(): Promise<number>;
      answers?(port: number): Promise<boolean>;
      waitMs?: number;
    },
  ) {}

  async ports(machineId: string): Promise<RemotePort[]> {
    const machine = this.#machine(machineId);
    const result = await machine.runScript(PORTS_SCRIPT, 20_000);
    const found = parsePorts(result.stdout);
    if (!found) throw new Error(`${machine.label} did not say which apps are running. Try again.`);
    return found;
  }

  async open(machineId: string, port: number): Promise<RemotePreviewOpened> {
    const key = `${machineId}\n${port}`;
    let forward = this.#forwards.get(key);
    if (!forward || forward.over) {
      const machine = this.#machine(machineId);
      // Known before anything is awaited, so opening twice shares one link and closing reaches one still starting.
      const starting: Forward = { machineId, over: false, url: Promise.resolve("") };
      starting.url = this.#start(starting, machine, port);
      this.#forwards.set(key, starting);
      forward = starting;
    }
    try {
      return { port, url: await forward.url };
    } catch (error) {
      if (this.#forwards.get(key) === forward) this.#forwards.delete(key);
      throw error;
    }
  }

  close(machineId: string): void {
    for (const [key, forward] of [...this.#forwards]) if (forward.machineId === machineId) this.#end(key, forward);
  }

  closeAll(): void {
    for (const [key, forward] of [...this.#forwards]) this.#end(key, forward);
  }

  #end(key: string, forward: Forward): void {
    this.#forwards.delete(key);
    forward.over = true;
    forward.child?.kill();
  }

  async #start(forward: Forward, machine: PreviewMachine, port: number): Promise<string> {
    const closed = () => new Error(`The connection to ${machine.label} was closed.`);
    const local = await this.deps.freePort();
    if (forward.over) throw closed();
    const child = await machine.forward(local, port);
    let ended = false;
    let stderr = "";
    child.stderr?.on("data", (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-600);
    });
    const end = () => {
      ended = true;
      forward.over = true;
    };
    child.once("close", end);
    child.once("error", (error) => {
      stderr += error.message;
      end();
    });
    if (forward.over) {
      child.kill();
      throw closed();
    }
    forward.child = child;
    const answers = this.deps.answers ?? localAnswers;
    const deadline = Date.now() + (this.deps.waitMs ?? 20_000);
    while (!ended && !forward.over && Date.now() < deadline) {
      if ((await answers(local)) && !forward.over) return `http://127.0.0.1:${local}/`;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    if (!ended) child.kill();
    throw new Error(`Could not reach port ${port} on ${machine.label}. ${stderr.trim()}`.trim());
  }

  #machine(machineId: string): PreviewMachine {
    const machine = this.deps.machine(machineId);
    if (!machine) throw new Error("Connect to this machine first.");
    return machine;
  }
}

function localAnswers(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(1_000, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}
