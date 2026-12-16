import { encodePairingCode, RelayRoute, roomIdFromSecret, toBase64Url } from "@zli-v2/remote-protocol";

import type { MobileAccessStore } from "./MobileAccessStore.js";
import type { MobileGateway } from "./MobileGateway.js";
import type { RelayState } from "./RelayHost.js";

/**
 * The relay the ZLI project runs for everyone. Installed copies keep this address, so it is a name whose server can
 * change, never a server's own address.
 */
export const PUBLIC_RELAY_URL = "wss://relay.taxzy.dev";

/**
 * The relay this desktop uses: the public one, or the one in ZLI_RELAY_URL. "off" means none. So does anything that is
 * not a plain wss:// URL, since a mistyped address of someone's own relay must not send them to the public one.
 */
export function relayUrlFrom(value: string | undefined): string | undefined {
  const own = value?.trim();
  if (!own) return PUBLIC_RELAY_URL;
  const parsed = RelayRoute.shape.url.safeParse(own);
  return parsed.success ? parsed.data : undefined;
}

/** The text of a pairing code. It carries the relay route only when the caller passes one. */
export function desktopPairingCode(input: {
  name: string;
  hosts: string[];
  port: number;
  key: string;
  pending: { pairingId: string; secret: Uint8Array; expiresAt: number };
  relay?: RelayRoute;
}): string {
  return encodePairingCode({
    v: 1,
    name: input.name,
    hosts: input.hosts,
    port: input.port,
    key: input.key,
    pairingId: input.pending.pairingId,
    secret: toBase64Url(input.pending.secret),
    expiresAt: input.pending.expiresAt,
    ...(input.relay ? { relay: input.relay } : {}),
  });
}

interface RunningHost {
  start(): void;
  stop(): void;
}

export interface RelayLinkOptions {
  /** Undefined when this build has no relay set up. */
  readonly url: string | undefined;
  readonly store: Pick<MobileAccessStore, "relay" | "relaySecret">;
  readonly gateway: Pick<MobileGateway, "listening">;
  readonly createHost: (options: {
    route: RelayRoute;
    secret: Uint8Array;
    onState: (state: RelayState) => void;
  }) => RunningHost;
  readonly onChange: () => void;
}

/**
 * Keeps one relay host running while the relay is on, the gateway listens, and the build has a relay URL, and none
 * otherwise. Call sync() after any of those changes.
 */
export class RelayLink {
  readonly #options: RelayLinkOptions;
  #host: RunningHost | undefined;
  #room: string | undefined;
  #state: RelayState = "off";
  #error: string | undefined;

  constructor(options: RelayLinkOptions) {
    this.#options = options;
  }

  get available(): boolean {
    return this.#options.url !== undefined;
  }

  get state(): RelayState {
    return this.#state;
  }

  /** Why the relay host could not start. It never touches phone access on the LAN. */
  get errorMessage(): string | undefined {
    return this.#error;
  }

  /** Where phones find this desktop through the relay, while the relay is on. */
  route(): RelayRoute | undefined {
    const { url, store } = this.#options;
    if (!url || !store.relay.enabled) return undefined;
    const secret = store.relaySecret();
    return secret ? { url, room: roomIdFromSecret(secret) } : undefined;
  }

  sync(): void {
    const route = this.#options.gateway.listening ? this.route() : undefined;
    if (route && this.#host && this.#room === route.room) return;
    this.stop();
    const secret = this.#options.store.relaySecret();
    if (!route || !secret) return;
    try {
      const host: RunningHost = this.#options.createHost({
        route,
        secret,
        onState: (state) => {
          // A host that was stopped still reports "off" on its way out.
          if (this.#host !== host) return;
          this.#setState(state);
        },
      });
      this.#host = host;
      this.#room = route.room;
      host.start();
    } catch (error) {
      this.stop();
      const reason = error instanceof Error ? error.message : String(error);
      this.#error = `Connect from anywhere could not start: ${reason}`.slice(0, 500);
      this.#options.onChange();
    }
  }

  /** Dials the relay again with the same room, for example to take the room back from another PC. */
  retry(): void {
    const host = this.#host;
    if (!host) return;
    host.stop();
    host.start();
  }

  stop(): void {
    if (this.#error !== undefined) {
      this.#error = undefined;
      this.#options.onChange();
    }
    const host = this.#host;
    this.#host = undefined;
    this.#room = undefined;
    host?.stop();
    this.#setState("off");
  }

  #setState(state: RelayState): void {
    if (this.#state === state) return;
    this.#state = state;
    this.#options.onChange();
  }
}
