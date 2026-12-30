import { createSocket, type RemoteInfo, type Socket } from "node:dgram";
import { type NetworkInterfaceInfo, networkInterfaces } from "node:os";

import { NearbyComputer, PeerHostPlatform } from "@zli-v2/contracts";
import { Key32, REMOTE_PROTOCOL_VERSION } from "@zli-v2/remote-protocol";
import * as z from "zod";

import { AttemptLimiter } from "../../remote/AttemptLimiter.js";

/** Where a computer that shares itself listens for others asking who is there. */
export const NEARBY_PORT = 47_323;
const MAX_ANSWER_BYTES = 1_024;
const MAX_FOUND = 32;

const Question = z.object({ zli: z.literal("who"), v: z.literal(REMOTE_PROTOCOL_VERSION) });
const Answer = z.object({
  zli: z.literal("here"),
  v: z.literal(REMOTE_PROTOCOL_VERSION),
  key: Key32,
  name: z.string().trim().min(1).max(80),
  platform: PeerHostPlatform,
  port: z.number().int().min(1).max(65_535),
});

export type NearbySelf = { key: string; name: string; platform: PeerHostPlatform; port: number };

/** Answers other computers on this network while sharing is on. Says only a name, a system, a port and a public key. */
export class NearbyResponder {
  #socket: Socket | undefined;
  /** One answer goes out for one question, so this cannot be used to flood someone. */
  readonly #limiter = new AttemptLimiter(20, 10_000);

  constructor(
    private readonly self: () => Promise<NearbySelf | undefined>,
    private readonly options: { port?: number; host?: string; log?: (message: string) => void } = {},
  ) {}

  start(): Promise<void> {
    if (this.#socket) return Promise.resolve();
    const socket = createSocket({ type: "udp4", reuseAddr: true });
    this.#socket = socket;
    socket.on("message", (data, from) => void this.#answer(socket, data, from).catch(() => undefined));
    return new Promise((resolve) => {
      // Without it the computer only does not show in lists. An invitation still works.
      socket.on("error", (error) => {
        this.options.log?.(`Nearby computers cannot find this one: ${error.message}`);
        this.stop();
        resolve();
      });
      socket.bind({ port: this.options.port ?? NEARBY_PORT, address: this.options.host ?? "0.0.0.0" }, () => {
        socket.unref();
        resolve();
      });
    });
  }

  stop(): void {
    const socket = this.#socket;
    this.#socket = undefined;
    try {
      socket?.close();
    } catch {
      // Closed already.
    }
  }

  async #answer(socket: Socket, data: Buffer, from: RemoteInfo): Promise<void> {
    if (!isLocal(from.address) || !read(data, Question) || !this.#limiter.allow(from.address)) return;
    const self = await this.self();
    if (!self || this.#socket !== socket) return;
    const answer = { zli: "here", v: REMOTE_PROTOCOL_VERSION, ...self } satisfies z.infer<typeof Answer>;
    socket.send(JSON.stringify(answer), from.port, from.address);
  }
}

/** Asks this network who runs ZLI with sharing on, and waits a moment for the answers. */
export function findNearby(
  options: { targets?: string[]; port?: number; waitMs?: number; host?: string } = {},
): Promise<NearbyComputer[]> {
  const targets = options.targets ?? broadcastAddresses(networkInterfaces());
  const waitMs = options.waitMs ?? 1_200;
  const found = new Map<string, NearbyComputer>();
  return new Promise((resolve) => {
    const socket = createSocket("udp4");
    const timers: NodeJS.Timeout[] = [];
    const end = () => {
      for (const timer of timers) clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // Closed already.
      }
      resolve([...found.values()].sort((left, right) => left.name.localeCompare(right.name)));
    };
    socket.on("error", end);
    socket.on("message", (data, from) => {
      const answer = isLocal(from.address) ? read(data, Answer) : undefined;
      if (!answer || (!found.has(answer.key) && found.size >= MAX_FOUND)) return;
      const { key, name, platform, port } = answer;
      const hosts = [...new Set([...(found.get(key)?.hosts ?? []), from.address])].slice(0, 8);
      found.set(key, NearbyComputer.parse({ key, name, platform, port, hosts }));
    });
    socket.bind({ port: 0, address: options.host ?? "0.0.0.0" }, () => {
      socket.setBroadcast(true);
      const ask = () => {
        const question = JSON.stringify({ zli: "who", v: REMOTE_PROTOCOL_VERSION } satisfies z.infer<typeof Question>);
        // A network that is gone refuses the packet; the others still get theirs.
        for (const target of targets) socket.send(question, options.port ?? NEARBY_PORT, target, () => undefined);
      };
      ask();
      // Wi-Fi drops broadcasts now and then.
      timers.push(setTimeout(ask, waitMs / 3), setTimeout(end, waitMs));
    });
  });
}

function read<T>(data: Buffer, shape: z.ZodType<T>): T | undefined {
  if (data.byteLength > MAX_ANSWER_BYTES) return undefined;
  try {
    return shape.safeParse(JSON.parse(data.toString("utf8"))).data;
  } catch {
    return undefined;
  }
}

/** The address that reaches everyone on each of this computer's networks. */
export function broadcastAddresses(interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>): string[] {
  const found = new Set<string>();
  for (const entry of Object.values(interfaces).flatMap((list) => list ?? [])) {
    if (entry.family !== "IPv4" || entry.internal || !isLocal(entry.address)) continue;
    const mask = entry.netmask.split(".").map(Number);
    const address = entry.address.split(".").map((part, index) => Number(part) | (~(mask[index] ?? 255) & 255));
    found.add(address.join("."));
  }
  return [...found];
}

/** Private ranges only: this never asks or answers a computer on the internet. */
function isLocal(address: string): boolean {
  return /^(?:10\.|127\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.)/u.test(address);
}
