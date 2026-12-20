import * as z from "zod";

import { Key32 } from "./messages.js";
import { RelayRoomId, RelayUrlSchema } from "./peerProtocol.js";

/** WebSocket endpoint path on the blind E2E relay server. */
export const RELAY_PATH = "/relay";

export const RelaySessionId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/u);

/**
 * Messages sent over the blind relay control socket.
 * The relay only sees room IDs, session IDs, and opaque base64/text payloads; it never holds or sees
 * any X25519 secret keys, invitation secrets, device credentials, project names, or plaintext runtime frames.
 */
export const RelayToServerMessage = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("relay.host"),
    roomId: RelayRoomId,
    hostToken: Key32,
  }),
  z.object({
    type: z.literal("relay.join"),
    roomId: RelayRoomId,
  }),
  z.object({
    type: z.literal("relay.data"),
    sessionId: RelaySessionId.optional(),
    encoding: z.enum(["utf8", "base64"]),
    payload: z.string(),
  }),
  z.object({
    type: z.literal("relay.close"),
    sessionId: RelaySessionId,
    code: z.number().int().min(1000).max(4999).optional(),
  }),
]);
export type RelayToServerMessage = z.infer<typeof RelayToServerMessage>;

export const RelayFromServerMessage = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("relay.registered"),
    roomId: RelayRoomId,
  }),
  z.object({
    type: z.literal("relay.joined"),
    roomId: RelayRoomId,
    sessionId: RelaySessionId,
  }),
  z.object({
    type: z.literal("relay.peer.joined"),
    sessionId: RelaySessionId,
  }),
  z.object({
    type: z.literal("relay.data"),
    sessionId: RelaySessionId,
    encoding: z.enum(["utf8", "base64"]),
    payload: z.string(),
  }),
  z.object({
    type: z.literal("relay.peer.closed"),
    sessionId: RelaySessionId,
    code: z.number().int().min(1000).max(4999).optional(),
  }),
  z.object({
    type: z.literal("relay.error"),
    code: z.enum(["room-not-found", "room-taken", "bad-request", "rate-limited", "host-offline", "session-limit"]),
    message: z.string().min(1).max(300),
  }),
]);
export type RelayFromServerMessage = z.infer<typeof RelayFromServerMessage>;

/** Normalizes a user-configured relay URL (accepting ws://, wss://, http://, https://) into a ws(s)://.../relay endpoint. */
export function normalizeRelayUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("Relay URL cannot be empty.");
  const withScheme = /^https?:\/\//iu.test(trimmed) ? trimmed.replace(/^http/iu, "ws") : trimmed;
  const parsed = new URL(withScheme);
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    throw new Error("Relay URL must use ws:// or wss://.");
  }
  parsed.hash = "";
  parsed.search = "";
  const pathname = parsed.pathname.replace(/\/+$/u, "");
  parsed.pathname = pathname.endsWith(RELAY_PATH) ? pathname : `${pathname}${RELAY_PATH}`;
  return RelayUrlSchema.parse(parsed.toString());
}
