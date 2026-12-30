import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import type { RuntimeTransport } from "@zli-v2/client-runtime";
import { WebSocket } from "ws";

import type { SshChild, SshSpawner, SshTool } from "../sshProcess.js";

/** A runtime transport over a loopback WebSocket, as this computer's runtime is reached. */
export function webSocketTransport(url: string): Promise<RuntimeTransport> {
  const socket = new WebSocket(url);
  return new Promise((resolve, reject) => {
    socket.once("error", reject);
    socket.once("open", () =>
      resolve({
        send: (message) => socket.send(JSON.stringify(message)),
        close: () => socket.close(),
        onMessage: (listener) => {
          const wrapped = (data: WebSocket.RawData) => listener(JSON.parse(data.toString()));
          socket.on("message", wrapped);
          return () => socket.off("message", wrapped);
        },
        onClose: (listener) => {
          socket.on("close", listener);
          return () => socket.off("close", listener);
        },
      }),
    );
  });
}

/** A stand-in for an OpenSSH process: tests write its output and end it with an exit code. */
export type FakeChild = SshChild & {
  /** What ZLI wrote to the child's stdin. */
  input: PassThrough;
  output: PassThrough;
  errors: PassThrough;
  exit(code: number | null): void;
  killed: boolean;
};

export function fakeChild(): FakeChild {
  const events = new EventEmitter();
  const input = new PassThrough();
  const output = new PassThrough();
  const errors = new PassThrough();
  let exited = false;
  const child = {
    input,
    output,
    errors,
    killed: false,
    stdin: {
      write: (chunk: string) => input.write(chunk),
      end: (chunk?: string) => {
        if (chunk === undefined) input.end();
        else input.end(chunk);
      },
      on: (event: "error", listener: (error: Error) => void) => input.on(event, listener),
    },
    stdout: output,
    stderr: errors,
    once: (event: string, listener: (...args: never[]) => void) => {
      events.once(event, listener as (...args: unknown[]) => void);
      return child;
    },
    kill: () => {
      child.killed = true;
      child.exit(null);
      return true;
    },
    exit: (code: number | null) => {
      if (exited) return;
      exited = true;
      // Output written before the exit is delivered first, as with a real pipe.
      setImmediate(() => events.emit("close", code));
    },
  };
  return child as unknown as FakeChild;
}

export type SpawnCall = { tool: SshTool; args: readonly string[]; env: NodeJS.ProcessEnv; child: FakeChild };

/** Records each spawn and lets `respond` script the child. */
export function fakeSpawner(respond: (call: SpawnCall) => void): { spawner: SshSpawner; calls: SpawnCall[] } {
  const calls: SpawnCall[] = [];
  const spawner: SshSpawner = (tool, args, env) => {
    const call = { tool, args, env, child: fakeChild() };
    calls.push(call);
    queueMicrotask(() => respond(call));
    return call.child;
  };
  return { spawner, calls };
}

/** The command line ZLI asked the host to run, the last ssh argument. */
export function remoteVerb(call: SpawnCall): string {
  return (call.args.at(-1) ?? "").split(" ").at(-1) ?? "";
}

/** Everything ZLI wrote to the child's stdin, once it closed it: the script a `sh -s` call runs. */
export async function remoteScript(call: SpawnCall): Promise<string> {
  call.child.input.setEncoding("utf8");
  let script = "";
  for await (const chunk of call.child.input) script += chunk;
  return script;
}
