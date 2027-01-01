import { execFile } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";

import { V2_ROOT } from "./desktop-fixtures.js";

const run = promisify(execFile);
const docker = async (...args: string[]) => (await run("docker", args, { maxBuffer: 8_000_000 })).stdout.trim();
const IMAGE = "zli-e2e-sandbox";

type Box = { id: string; name: string; state: string; from: string };
export type SandboxService = {
  url: string;
  boxes: Box[];
  /** What was asked of the service, as "METHOD /path". */
  calls: string[];
  /** How long a request for SSH takes, so a test can act while a sandbox is still being reached. */
  sshDelayMs: number;
  close(): Promise<void>;
};

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  let body = "";
  for await (const chunk of request) body += chunk;
  return body ? (JSON.parse(body) as Record<string, unknown>) : {};
}

/**
 * InstaBox's API with its machines made on this computer: Docker containers when `machines` is set, so a snapshot
 * really holds what was installed. Without it a machine is made but its SSH server never answers.
 */
export async function sandboxService(options: {
  machines: boolean;
  /** A shell script each new container runs as its user before anyone connects. */
  prepare?: string;
}): Promise<SandboxService> {
  const boxes: Box[] = [];
  const calls: string[] = [];
  const images: string[] = [];
  const prefix = `zli-e2e-${process.pid}-${Date.now().toString(36)}`;
  if (options.machines) await docker("build", "-q", "-t", IMAGE, join(V2_ROOT, "tests/e2e/sandbox-machine"));
  const containerOf = (id: string) => `${prefix}-${id}`;

  const answer = async (request: IncomingMessage, response: ServerResponse) => {
    const send = (value: unknown, status = 200) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(value));
    };
    const { pathname } = new URL(request.url ?? "/", "http://x");
    const body = await readBody(request);
    calls.push(`${request.method} ${pathname}`);
    const [, , kind, id = "", part] = pathname.split("/");
    if (kind === "usage") return send({ machines: boxes.length, plan: "test" });
    if (kind === "snapshots") return send({ id, status: "ready" });
    if (kind !== "machines") return send({ error: { code: "not_found", message: "Not here" } }, 404);
    if (!id && request.method === "GET") return send({ machines: boxes, nextCursor: null });
    if (!id) {
      const from = String(body.snapshotId ?? IMAGE);
      const box = { id: `m${boxes.length + 1}`, name: String(body.name ?? "box"), state: "running", from };
      if (options.machines) {
        const name = containerOf(box.id);
        await docker("run", "-d", "--name", name, "-p", "127.0.0.1::22", from);
        if (options.prepare) await docker("exec", "-u", "dev", "-w", "/home/dev", name, "sh", "-c", options.prepare);
      }
      boxes.push(box);
      return send(box);
    }
    const box = boxes.find((entry) => entry.id === id);
    if (!box) return send({ error: { code: "not_found", message: "No such machine" } }, 404);
    if (part === "connections") {
      await new Promise((resolve) => setTimeout(resolve, service.sshDelayMs));
      const publicKey = String(body.publicKey);
      if (!options.machines || !/^ssh-ed25519 [A-Za-z0-9+/=]+( [\w@.-]+)?$/u.test(publicKey)) {
        return send({ error: { code: "unavailable", message: "SSH is not ready on this machine." } }, 503);
      }
      const name = containerOf(id);
      const sign = `d=$(mktemp -d); echo '${publicKey}' > $d/k.pub; ssh-keygen -q -s /ca/user -I dev -n dev -V -5m:+1h $d/k.pub; cat $d/k-cert.pub`;
      const [certificate, ca, port] = await Promise.all([
        docker("exec", name, "sh", "-c", sign),
        docker("exec", name, "cat", "/ca/host.pub"),
        docker("port", name, "22/tcp"),
      ]);
      return send({
        host: "127.0.0.1",
        port: Number(port.split("\n")[0]?.split(":").at(-1)),
        username: "dev",
        certificate,
        ttlSeconds: 3_600,
        hostTrust: { type: "ca", publicKey: ca.split(" ").slice(0, 2).join(" "), principals: ["127.0.0.1"] },
      });
    }
    if (part === "snapshots") {
      const image = `${prefix}-copy-${images.length + 1}`;
      await docker("commit", containerOf(id), image);
      images.push(image);
      return send({ id: image, status: "ready" });
    }
    if (request.method === "DELETE" && !part) {
      boxes.splice(boxes.indexOf(box), 1);
      if (options.machines) await docker("rm", "-f", containerOf(id));
      return send({});
    }
    return send(part ? {} : box);
  };
  const service: SandboxService = {
    url: "",
    boxes,
    calls,
    sshDelayMs: 0,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      if (!options.machines) return;
      for (const box of boxes) await docker("rm", "-f", containerOf(box.id)).catch(() => undefined);
      for (const image of images) await docker("rmi", "-f", image).catch(() => undefined);
    },
  };
  const server = createServer((request, response) => {
    answer(request, response).catch((error: unknown) => {
      response.writeHead(500, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { code: "failed", message: String(error) } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  service.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return service;
}
/** A model that answers every turn the same way, for the real Codex CLI on a container. It speaks the Responses API. */
export async function standInModel(reply: string): Promise<{ port: number; asked: string[]; close(): Promise<void> }> {
  const asked: string[] = [];
  const server = createServer((request, response) => {
    void readBody(request)
      .catch(() => ({}))
      .then((body) => {
        if (request.method !== "POST" || !request.url?.endsWith("/responses")) {
          response.writeHead(404, { "Content-Type": "application/json" });
          response.end("{}");
          return;
        }
        asked.push(JSON.stringify(body));
        const item = {
          type: "message",
          role: "assistant",
          id: "msg_1",
          status: "completed",
          content: [{ type: "output_text", text: reply, annotations: [] }],
        };
        const usage = { input_tokens: 10, output_tokens: 10, total_tokens: 20 };
        const events = [
          { type: "response.created", response: { id: "resp_1" } },
          { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
          { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: reply },
          { type: "response.output_item.done", output_index: 0, item },
          { type: "response.completed", response: { id: "resp_1", status: "completed", output: [item], usage } },
        ];
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        for (const event of events) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        response.end();
      });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    asked,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
