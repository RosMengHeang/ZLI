import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { TLSSocket } from "node:tls";
import { WebSocket, WebSocketServer } from "ws";

import { MobileAccessStore } from "../apps/desktop/src/remote/MobileAccessStore.js";
import { MobileGateway, PHONE_SOCKET_OPTIONS } from "../apps/desktop/src/remote/MobileGateway.js";
import { PairingWindow } from "../apps/desktop/src/remote/PairingWindow.js";
import { RelayHost, type RelaySocketOptions } from "../apps/desktop/src/remote/RelayHost.js";
import { NodeRelay } from "../apps/relay/server/NodeRelay.js";
import {
  fromBase64Url,
  generateKeyPair,
  openRemoteSession,
  type RemoteSession,
  webCryptoRandomBytes as random,
  relayUrl,
  roomIdFromSecret,
  toBase64Url,
  type WebSocketLike,
} from "../packages/remote-protocol/src/index.js";

const loopback = "127.0.0.1";
const timeoutMs = 8_000;

export function certificateAlert(days: number | undefined) {
  if (days === undefined || !Number.isFinite(days)) return "missing";
  if (days <= 7) return "critical";
  if (days <= 14) return "urgent";
  if (days <= 30) return "renewal-due";
  return undefined;
}

async function until(done: () => boolean) {
  const deadline = performance.now() + timeoutMs;
  while (!done()) {
    if (performance.now() >= deadline) throw new Error("Timeout");
    await delay(20);
  }
}

async function chat(session: RemoteSession, threadId: string) {
  const commandId = randomUUID();
  let accepted: boolean | undefined;
  session.transport.onClose(() => {
    accepted ??= false;
  });
  session.transport.onMessage((message) => {
    const { type, response } = message as { type: string; response?: { commandId: string; accepted: boolean } };
    if (type === "response" && response?.commandId === commandId) accepted = response.accepted;
  });
  session.transport.send({
    type: "command",
    request: { protocolVersion: 1, commandId, command: { type: "thread.send", threadId, text: commandId } },
  });
  await until(() => accepted !== undefined);
  if (!accepted) throw new Error("Chat failed");
  session.transport.close();
}

export async function relaySmoke(usePublic = false) {
  const started = performance.now();
  const timingsMs: Record<string, number> = {};
  let stage = "setup";
  let since = started;
  function next(name: string) {
    const now = performance.now();
    timingsMs[stage] = Math.round(now - since);
    since = now;
    stage = name;
  }

  const cleanup = new AsyncDisposableStack();
  let certificateDays: number | undefined;
  let failedAt: string | undefined;
  try {
    const directory = await mkdtemp(join(tmpdir(), "zli-relay-smoke-"));
    cleanup.defer(() => rm(directory, { recursive: true, force: true }));
    const url = usePublic ? "wss://relay.taxzy.dev" : "wss://relay.test";
    let destination = url;
    if (!usePublic) {
      const relay = new NodeRelay({ host: loopback, port: 0 });
      destination = `ws://${loopback}:${await relay.start()}`;
      cleanup.defer(() => relay.stop());
    }
    function dial(address: string, options: RelaySocketOptions) {
      if (new URL(address).origin !== url) throw new Error("Unexpected relay");
      const socket = new WebSocket(destination + new URL(address).pathname, { ...options, rejectUnauthorized: true });
      cleanup.defer(() => socket.terminate());
      if (usePublic) {
        socket.once("upgrade", ({ socket }) => {
          if (!(socket instanceof TLSSocket)) return;
          const expiry = Date.parse(socket.getPeerCertificate().valid_to);
          certificateDays = Math.min(certificateDays ?? Infinity, Math.floor((expiry - Date.now()) / 86_400_000));
        });
      }
      return socket;
    }

    const environmentId = randomUUID();
    const threadId = randomUUID();
    const runtime = new WebSocketServer({ host: loopback, port: 0, maxPayload: 16_384 });
    cleanup.defer(async () => {
      for (const socket of runtime.clients) socket.terminate();
      await new Promise<void>((resolve) => runtime.close(() => resolve()));
    });
    await once(runtime, "listening");
    const address = runtime.address();
    if (!address || typeof address === "string") throw new Error("Runtime unavailable");
    runtime.on("connection", (socket) => {
      socket.on("error", () => socket.terminate());
      socket.on("message", (data) => {
        try {
          const { type, request } = JSON.parse(data.toString());
          if (type === "hello") {
            const environment = { environmentId, label: "Synthetic", protocolVersion: 1, capabilities: {} };
            socket.send(JSON.stringify({ type, protocolVersion: 1, environment }));
          } else if (type === "command") {
            const { commandId, command } = request;
            const accepted =
              command.type === "thread.send" && command.threadId === threadId && command.text === commandId;
            socket.send(JSON.stringify({ type: "response", response: { commandId, accepted } }));
          }
        } catch {
          socket.terminate();
        }
      });
    });

    const store = new MobileAccessStore(
      join(directory, "mobile.json"),
      { seal: toBase64Url, open: fromBase64Url },
      random,
    );
    await store.load();
    const pairing = new PairingWindow(random);
    const gateway = new MobileGateway({
      store,
      pairing,
      random,
      upstream: async () => ({ url: `ws://${loopback}:${address.port}`, token: "synthetic", environmentId }),
      projection: () => ({ projects: [], worktrees: [], reviews: [] }),
      desktopName: () => "Synthetic",
      hosts: () => [loopback],
      onChange: () => undefined,
      approvePairing: async (request) => request.route === "relay",
    });
    await gateway.start({ host: loopback, port: 0 });
    cleanup.defer(() => gateway.stop());
    const secret = random(32);
    const route = { url, room: roomIdFromSecret(secret) };
    const online = Promise.withResolvers<void>();
    const host = new RelayHost({
      route,
      secret,
      gateway,
      createSocket: dial,
      onState(state) {
        if (state === "online") online.resolve();
        else if (state !== "connecting") online.reject(new Error("Offline"));
      },
    });
    cleanup.defer(() => host.stop());
    next("connect");
    host.start();
    await online.promise;
    if (usePublic && !Number.isFinite(certificateDays)) throw new Error("Missing certificate");
    next("pair");
    const phone = {
      url: relayUrl(route, "phone"),
      serverPublicKey: (await store.keyPair()).publicKey,
      clientStatic: generateKeyPair(random),
      random,
      createSocket: (address: string) => dial(address, PHONE_SOCKET_OPTIONS) as unknown as WebSocketLike,
      timeoutMs,
    };
    const pending = pairing.open();
    const session = await openRemoteSession({
      ...phone,
      target: { mode: "pair", pairingId: pending.pairingId, pairingSecret: pending.secret, deviceName: "Synthetic" },
    });
    if (!session.paired) throw new Error("Missing pairing");
    next("chat");
    await chat(session, threadId);
    next("disconnect");
    await until(() => gateway.connectedDeviceIds().size === 0);
    next("resume");
    const { deviceId, credential } = session.paired;
    const resumed = await openRemoteSession({
      ...phone,
      target: { mode: "resume", deviceId, credential: fromBase64Url(credential) },
    });
    next("resumedChat");
    await chat(resumed, threadId);
  } catch {
    failedAt = stage;
  } finally {
    next("cleanup");
    try {
      await cleanup.disposeAsync();
    } catch {
      failedAt ??= stage;
    }
    next("done");
  }
  return {
    target: usePublic ? "public" : "local",
    ok: !failedAt,
    failedAt,
    certificateDays,
    certificateAlert: usePublic ? certificateAlert(certificateDays) : undefined,
    timingsMs,
    totalMs: Math.round(performance.now() - started),
  };
}
