import type { PeerGrant, PeerHostPlatform } from "@zli-v2/contracts";

import { fromBase64Url, type RandomBytes, toBase64Url, utf8Decode, utf8Encode } from "./bytes.js";
import type { CreateWebSocket, RemoteCloseInfo, RemoteTransport, WebSocketLike } from "./client.js";
import { askCode, askCommit, type KeyPair, type SecureChannel, startClientHandshake } from "./crypto.js";
import { ServerWelcome } from "./messages.js";
import {
  isPeerControlType,
  PEER_ASK_ID,
  PEER_ASK_SECRET,
  type PeerClientControl,
  PeerCloseCode,
  PeerServerControl,
} from "./peerProtocol.js";
import { RelayFromServerMessage } from "./relayProtocol.js";

export type PeerConnectTarget =
  | {
      mode: "pair";
      inviteId: string;
      inviteSecret: Uint8Array;
      peerName: string;
      peerPlatform: PeerHostPlatform;
      onPending?: (message: string) => void;
    }
  | {
      /** Asks a computer on the same network, without an invitation. */
      mode: "ask";
      peerName: string;
      peerPlatform: PeerHostPlatform;
      /** The digits the host shows too. The person compares them. */
      onCode(code: string): void;
      onPending?: (message: string) => void;
    }
  | {
      mode: "resume";
      peerId: string;
      credential: Uint8Array;
    };

export type PeerConnectEndpoint = { kind: "lan"; url: string } | { kind: "relay"; url: string; roomId: string };

export type PeerReady = Extract<PeerServerControl, { type: "peer.ready" }>;

export type PeerFailure =
  | "network"
  | "timeout"
  | "protocol"
  | "handshake"
  | "not-paired"
  | "invite-invalid"
  | "rejected"
  | "rate-limited"
  | "unavailable";

export class PeerConnectError extends Error {
  override name = "PeerConnectError";
  constructor(
    readonly failure: PeerFailure,
    message: string,
  ) {
    super(message);
  }
}

export function peerFailureForCloseCode(code: number): PeerFailure {
  switch (code) {
    case PeerCloseCode.protocol:
      return "protocol";
    case PeerCloseCode.handshake:
      return "handshake";
    case PeerCloseCode.notPaired:
      return "not-paired";
    case PeerCloseCode.inviteInvalid:
      return "invite-invalid";
    case PeerCloseCode.rejected:
      return "rejected";
    case PeerCloseCode.rateLimited:
      return "rate-limited";
    case PeerCloseCode.tryAgain:
      return "unavailable";
    default:
      return "network";
  }
}

const peerFailureMessages: Record<PeerFailure, string> = {
  network: "Could not reach the host computer.",
  timeout: "The host computer did not respond in time.",
  protocol: "The encrypted session was interrupted by an unreadable frame.",
  handshake: "The host computer could not prove its identity key.",
  "not-paired": "Access was revoked by the host computer. Request a new invitation to reconnect.",
  "invite-invalid": "That invitation expired, was revoked, or was already used.",
  rejected: "The host declined this connection request.",
  "rate-limited": "Too many attempts. Wait a minute and try again.",
  unavailable: "The host computer is offline or still starting ZLI.",
};

export function peerFailureMessage(failure: PeerFailure): string {
  return peerFailureMessages[failure];
}

export type PeerSession = {
  transport: RemoteTransport;
  ready: PeerReady;
  via: "lan" | "relay";
  paired?: { peerId: string; credential: string; grant: PeerGrant };
  onGrantUpdated(listener: (grant: PeerGrant) => void): () => void;
  onRevoked(listener: (reason: string) => void): () => void;
};

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return copy.buffer;
}

function frameBytes(data: unknown): Uint8Array | undefined {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return undefined;
}

/**
 * Opens an end-to-end encrypted ZLI-to-ZLI peer session over either a direct LAN WebSocket or a blind
 * E2E internet relay. Uses the exact same Noise-KK X25519 + ChaCha20-Poly1305 channel in both modes.
 */
export function openPeerSession(options: {
  endpoint: PeerConnectEndpoint;
  serverPublicKey: Uint8Array;
  clientStatic: KeyPair;
  target: PeerConnectTarget;
  random: RandomBytes;
  createSocket: CreateWebSocket;
  /** Timeout for connecting and completing the Noise-KK handshake before approval begins. */
  timeoutMs?: number;
  /** Timeout while waiting for the host to explicitly approve or reject a join request. Defaults to 125s. */
  approvalTimeoutMs?: number;
  /** Stops before the session is open. */
  signal?: AbortSignal;
}): Promise<PeerSession> {
  const { endpoint, target } = options;
  return new Promise((resolve, reject) => {
    let socket: WebSocketLike;
    try {
      socket = options.createSocket(endpoint.url);
    } catch {
      reject(new PeerConnectError("network", peerFailureMessage("network")));
      return;
    }
    socket.binaryType = "arraybuffer";

    const handshake = startClientHandshake({
      serverPublicKey: options.serverPublicKey,
      clientStatic: options.clientStatic,
      target:
        target.mode === "pair"
          ? { mode: "pair", pairingId: target.inviteId, pairingSecret: target.inviteSecret }
          : target.mode === "ask"
            ? { mode: "pair", pairingId: PEER_ASK_ID, pairingSecret: PEER_ASK_SECRET }
            : { mode: "resume", deviceId: target.peerId },
      random: options.random,
    });

    let relayJoined = endpoint.kind === "lan";
    let channel: SecureChannel | undefined;
    let paired: PeerSession["paired"];
    /** This computer's half of the code, until it is sent. */
    let askNonce: Uint8Array | undefined;
    let settled = false;
    let closed = false;
    let rejectedMessage: string | undefined;

    const messageListeners = new Set<(message: unknown) => void>();
    const closeListeners = new Set<(info: RemoteCloseInfo) => void>();
    const grantListeners = new Set<(grant: PeerGrant) => void>();
    const revokedListeners = new Set<(reason: string) => void>();

    const fail = (failure: PeerFailure, code: number = PeerCloseCode.protocol, detail?: string) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new PeerConnectError(failure, detail || peerFailureMessage(failure)));
      }
      if (!closed) {
        closed = true;
        try {
          socket.close(code);
        } catch {
          // Already closing.
        }
      }
    };

    const connectTimeout = options.timeoutMs ?? (endpoint.kind === "lan" ? 5_000 : 12_000);
    let timer = setTimeout(() => fail("timeout", 1000), connectTimeout);
    const stop = () => {
      // An open session belongs to the caller, who may still have something to say on it.
      if (!settled) fail("rejected", 1000, "Asking to connect was cancelled.");
    };
    if (options.signal?.aborted) return stop();
    options.signal?.addEventListener("abort", stop, { once: true });

    const sendRawText = (text: string) => {
      if (closed) return;
      if (endpoint.kind === "relay") {
        socket.send(JSON.stringify({ type: "relay.data", encoding: "utf8", payload: text }));
      } else {
        socket.send(text);
      }
    };

    const sendRawBytes = (bytes: Uint8Array) => {
      if (closed) return;
      if (endpoint.kind === "relay") {
        socket.send(JSON.stringify({ type: "relay.data", encoding: "base64", payload: toBase64Url(bytes) }));
      } else {
        socket.send(toArrayBuffer(bytes));
      }
    };

    const sendControl = (message: PeerClientControl) => {
      if (channel) sendRawBytes(channel.sealJson(message));
    };

    const transport: RemoteTransport = {
      send(message) {
        if (closed || !channel) return;
        sendRawBytes(channel.sealJson(message));
      },
      close() {
        if (closed) return;
        closed = true;
        socket.close(1000);
      },
      onMessage(listener) {
        messageListeners.add(listener);
        return () => messageListeners.delete(listener);
      },
      onClose(listener) {
        closeListeners.add(listener);
        return () => closeListeners.delete(listener);
      },
    };

    const handlePeerPayload = (kind: "text" | "binary", payload: string | Uint8Array) => {
      if (closed) return;
      if (!channel) {
        if (kind !== "text" || typeof payload !== "string") return fail("protocol");
        let welcome: ServerWelcome;
        try {
          welcome = ServerWelcome.parse(JSON.parse(payload));
          channel = handshake.finish(welcome);
        } catch {
          return fail("handshake", PeerCloseCode.handshake);
        }
        if (target.mode === "pair") {
          sendControl({
            type: "peer.join",
            peerName: target.peerName,
            peerPlatform: target.peerPlatform,
          });
        } else if (target.mode === "ask") {
          askNonce = options.random(32);
          sendControl({
            type: "peer.ask",
            peerName: target.peerName,
            peerPlatform: target.peerPlatform,
            commit: toBase64Url(askCommit(askNonce)),
          });
        } else {
          sendControl({
            type: "peer.auth",
            credential: toBase64Url(target.credential),
          });
        }
        return;
      }

      if (kind !== "binary" || !(payload instanceof Uint8Array)) return fail("protocol");
      let message: unknown;
      try {
        message = channel.openJson(payload);
      } catch {
        return fail("protocol");
      }

      const type = (message as { type?: unknown } | null)?.type;
      if (isPeerControlType(type)) {
        const control = PeerServerControl.safeParse(message);
        if (!control.success) return fail("protocol");
        switch (control.data.type) {
          case "peer.code": {
            if (target.mode !== "ask" || !askNonce) return fail("protocol");
            const nonce = askNonce;
            askNonce = undefined;
            sendControl({ type: "peer.reveal", nonce: toBase64Url(nonce) });
            target.onCode(askCode(channel, nonce, fromBase64Url(control.data.nonce)));
            return;
          }
          case "peer.pending":
            if (target.mode !== "resume") {
              clearTimeout(timer);
              timer = setTimeout(() => fail("timeout", 1000), options.approvalTimeoutMs ?? 125_000);
              target.onPending?.(control.data.message);
            }
            return;
          case "peer.rejected":
            rejectedMessage = control.data.reason;
            return fail("rejected", PeerCloseCode.rejected, control.data.reason);
          case "peer.approved":
            if (target.mode === "resume" || askNonce || paired) return fail("protocol");
            paired = {
              peerId: control.data.peerId,
              credential: control.data.credential,
              grant: control.data.grant,
            };
            return;
          case "peer.ready":
            if (settled) return fail("protocol");
            if (target.mode !== "resume" && !paired) return fail("protocol");
            settled = true;
            clearTimeout(timer);
            resolve({
              transport,
              ready: control.data,
              via: endpoint.kind,
              ...(paired ? { paired } : {}),
              onGrantUpdated(listener) {
                grantListeners.add(listener);
                return () => grantListeners.delete(listener);
              },
              onRevoked(listener) {
                revokedListeners.add(listener);
                return () => revokedListeners.delete(listener);
              },
            });
            return;
          case "peer.grant.updated":
            for (const listener of grantListeners) listener(control.data.grant);
            return;
          case "peer.revoked":
            for (const listener of revokedListeners) listener(control.data.reason);
            return;
        }
      }

      if (!settled) return fail("protocol");
      for (const listener of messageListeners) listener(message);
    };

    socket.onopen = () => {
      if (endpoint.kind === "relay") {
        socket.send(JSON.stringify({ type: "relay.join", roomId: endpoint.roomId }));
      } else {
        sendRawText(JSON.stringify(handshake.hello));
      }
    };

    socket.onerror = () => {
      if (!settled) fail("network", 1000);
    };

    socket.onclose = (event) => {
      const failure = peerFailureForCloseCode(event.code);
      closed = true;
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new PeerConnectError(failure, rejectedMessage || peerFailureMessage(failure)));
        return;
      }
      const mappedFailure =
        failure === "invite-invalid" ? "pairing-code" : failure === "rejected" ? "not-paired" : failure;
      for (const listener of closeListeners) listener({ failure: mappedFailure, code: event.code });
    };

    socket.onmessage = (event) => {
      if (closed) return;
      if (endpoint.kind === "relay") {
        const raw = typeof event.data === "string" ? undefined : frameBytes(event.data);
        const text = typeof event.data === "string" ? event.data : raw ? utf8Decode(raw) : undefined;
        if (!text) return fail("protocol");
        let relayMsg: ReturnType<typeof RelayFromServerMessage.parse>;
        try {
          relayMsg = RelayFromServerMessage.parse(JSON.parse(text));
        } catch {
          return fail("protocol");
        }
        switch (relayMsg.type) {
          case "relay.joined":
            if (relayJoined) return fail("protocol");
            relayJoined = true;
            sendRawText(JSON.stringify(handshake.hello));
            return;
          case "relay.data":
            if (!relayJoined) return fail("protocol");
            if (relayMsg.encoding === "utf8") {
              handlePeerPayload("text", relayMsg.payload);
            } else {
              handlePeerPayload("binary", fromBase64Url(relayMsg.payload));
            }
            return;
          case "relay.peer.closed": {
            const code = relayMsg.code ?? 1000;
            const failure = peerFailureForCloseCode(code);
            if (!settled) return fail(failure, code);
            closed = true;
            socket.close(code);
            return;
          }
          case "relay.error": {
            const failure: PeerFailure =
              relayMsg.code === "rate-limited"
                ? "rate-limited"
                : relayMsg.code === "room-not-found" || relayMsg.code === "host-offline"
                  ? "unavailable"
                  : "protocol";
            return fail(failure, PeerCloseCode.tryAgain, relayMsg.message);
          }
          default:
            return fail("protocol");
        }
      }

      if (typeof event.data === "string") {
        handlePeerPayload("text", event.data);
        return;
      }
      const bytes = frameBytes(event.data);
      if (!bytes) return fail("protocol");
      handlePeerPayload("binary", bytes);
    };
  });
}

export function peerCredentialBytes(credential: string): Uint8Array {
  return fromBase64Url(credential);
}

export function encodePeerFrame(bytes: Uint8Array): string {
  return toBase64Url(bytes);
}

export function decodePeerFrame(encoded: string): Uint8Array {
  return fromBase64Url(encoded);
}

export function encodePeerUtf8(text: string): Uint8Array {
  return utf8Encode(text);
}
