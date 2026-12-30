import { randomBytes } from "node:crypto";
import { hostname, networkInterfaces } from "node:os";

import { type PeerGrant, type PeerHostPlatform, PeerHostStatus, type RuntimeProjection } from "@zli-v2/contracts";
import { encodePeerInvite, keyFingerprint, type RandomBytes, toBase64Url } from "@zli-v2/remote-protocol";
import type { WebSocket } from "ws";

import { lanAddresses } from "../../remote/lanAddresses.js";
import type { SecretCodec } from "../../remote/MobileAccessStore.js";
import type { UpstreamTarget } from "../../remote/MobileGateway.js";
import { PairingWindow } from "../../remote/PairingWindow.js";
import { DEFAULT_PEER_PORT, PeerGateway } from "./PeerGateway.js";
import { type NearbySelf, NearbyResponder } from "./nearby.js";
import { PeerHostStore } from "./PeerHostStore.js";

export function currentPeerPlatform(platform: NodeJS.Platform = process.platform): PeerHostPlatform {
  if (platform === "darwin") return "macos";
  if (platform === "win32") return "windows";
  return "linux";
}

export function defaultHostName(): string {
  return (
    hostname()
      .replace(/\.local$/iu, "")
      .slice(0, 80) || "ZLI desktop"
  );
}

export interface PeerHostManagerOptions {
  settingsPath: string;
  codec: SecretCodec;
  upstream: () => Promise<UpstreamTarget>;
  projection: () => RuntimeProjection | undefined;
  hostName?: () => string;
  hostPlatform?: PeerHostPlatform;
  hosts?: () => string[];
  bindHost?: string;
  preferredPort?: number;
  nearbyPort?: number;
  random?: RandomBytes;
  now?: () => number;
  log?: (message: string, detail?: Record<string, unknown>) => void;
  createUpstreamSocket?: (url: string) => WebSocket;
  createRelaySocket?: (url: string) => WebSocket;
}

/**
 * Orchestrates host-side ZLI-to-ZLI desktop sharing: lifecycle, one-time invitations, pending approvals,
 * optional E2E relay tunnel, paired peer grants, and live revocation.
 */
export class PeerHostManager {
  readonly #options: PeerHostManagerOptions;
  readonly #store: PeerHostStore;
  readonly #invites: PairingWindow;
  readonly #gateway: PeerGateway;
  readonly #hostName: () => string;
  readonly #hostPlatform: PeerHostPlatform;
  readonly #hosts: () => string[];
  readonly #responder: NearbyResponder;
  readonly #listeners = new Set<(status: PeerHostStatus) => void>();

  #state: PeerHostStatus["state"] = "off";
  #errorMessage: string | undefined;
  #expiryTimer: NodeJS.Timeout | undefined;
  #loaded = false;

  constructor(options: PeerHostManagerOptions) {
    this.#options = options;
    const random = options.random ?? ((len: number) => new Uint8Array(randomBytes(len)));
    this.#store = new PeerHostStore(options.settingsPath, options.codec, random);
    this.#invites = new PairingWindow(random, options.now);
    this.#hostName = options.hostName ?? defaultHostName;
    this.#hostPlatform = options.hostPlatform ?? currentPeerPlatform();
    this.#hosts = options.hosts ?? (() => lanAddresses(networkInterfaces()));
    this.#gateway = new PeerGateway({
      store: this.#store,
      invites: this.#invites,
      random,
      upstream: options.upstream,
      projection: options.projection,
      hostName: this.#hostName,
      hostPlatform: this.#hostPlatform,
      hosts: this.#hosts,
      onChange: () => this.#publish(),
      ...(options.now ? { now: options.now } : {}),
      ...(options.log ? { log: options.log } : {}),
      ...(options.createUpstreamSocket ? { createUpstreamSocket: options.createUpstreamSocket } : {}),
      ...(options.createRelaySocket ? { createRelaySocket: options.createRelaySocket } : {}),
    });
    this.#responder = new NearbyResponder(() => this.#self(), {
      ...(options.bindHost ? { host: options.bindHost } : {}),
      ...(options.nearbyPort ? { port: options.nearbyPort } : {}),
      log: (message) => options.log?.(message),
    });
  }

  /** What other computers on this network see while sharing is on. */
  async #self(): Promise<NearbySelf | undefined> {
    const port = this.#gateway.port();
    if (this.#state !== "listening" || !port) return undefined;
    const { publicKey } = await this.#store.keyPair();
    return { key: toBase64Url(publicKey), name: this.#hostName(), platform: this.#hostPlatform, port };
  }

  /** This computer's own key, so its own answer is not taken for another computer. */
  async ownKey(): Promise<string | undefined> {
    return (await this.#self())?.key;
  }

  async init(): Promise<void> {
    if (this.#loaded) return;
    this.#loaded = true;
    await this.#store.load();
    if (this.#store.enabled) {
      await this.#startGateway();
    }
  }

  onStatus(listener: (status: PeerHostStatus) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async status(): Promise<PeerHostStatus> {
    await this.init();
    const connected = this.#gateway.connectedPeers();
    const port = this.#gateway.port();
    const hosts = this.#state === "listening" ? this.#hosts() : [];
    const relayUrl = this.#store.relayUrl;
    const relayRoom = this.#store.relayRoom;

    let fingerprint: string | undefined;
    let invite: PeerHostStatus["invite"];
    if (this.#store.enabled || this.#store.peers().length > 0) {
      const pair = await this.#store.keyPair();
      fingerprint = keyFingerprint(pair.publicKey);
      const pendingInvite = this.#invites.current();
      const canLan = this.#state === "listening" && port !== undefined && hosts.length > 0;
      const canRelay = Boolean(relayUrl && relayRoom);
      if (pendingInvite && (canLan || canRelay)) {
        invite = {
          code: encodePeerInvite({
            v: 1,
            hostName: this.#hostName(),
            hostPlatform: this.#hostPlatform,
            hosts: canLan ? hosts : [],
            ...(canLan ? { port } : {}),
            ...(canRelay ? { relayUrl, relayRoom } : {}),
            key: toBase64Url(pair.publicKey),
            inviteId: pendingInvite.pairingId,
            secret: toBase64Url(pendingInvite.secret),
            expiresAt: pendingInvite.expiresAt,
          }),
          expiresAt: new Date(pendingInvite.expiresAt).toISOString(),
        };
      }
    }

    return PeerHostStatus.parse({
      enabled: this.#store.enabled,
      state: this.#state,
      ...(this.#errorMessage ? { errorMessage: this.#errorMessage } : {}),
      hostName: this.#hostName(),
      hostPlatform: this.#hostPlatform,
      ...(fingerprint ? { fingerprint } : {}),
      hosts,
      ...(port ? { port } : {}),
      ...(relayUrl ? { relayUrl } : {}),
      relayState: this.#gateway.relayState,
      ...(this.#gateway.relayError ? { relayError: this.#gateway.relayError } : {}),
      ...(invite ? { invite } : {}),
      pending: this.#gateway.pendingApprovals(),
      peers: this.#store.peers().map((peer) => ({
        peerId: peer.peerId,
        name: peer.name,
        platform: peer.platform,
        fingerprint: keyFingerprint(peer.publicKey),
        grant: peer.grant,
        connected: connected.has(peer.peerId),
        ...(connected.has(peer.peerId) ? { via: connected.get(peer.peerId) } : {}),
        pairedAt: peer.pairedAt,
        ...(peer.lastSeenAt ? { lastSeenAt: peer.lastSeenAt } : {}),
      })),
    });
  }

  async setEnabled(enabled: boolean): Promise<PeerHostStatus> {
    await this.init();
    await this.#store.setEnabled(enabled);
    if (enabled) await this.#startGateway();
    else await this.#stopGateway();
    return this.status();
  }

  async setRelayUrl(relayUrl: string | null): Promise<PeerHostStatus> {
    await this.init();
    const normalized = await this.#store.setRelayUrl(relayUrl);
    if (this.#store.enabled && this.#gateway.listening) {
      if (normalized) {
        await this.#store.relayIdentity();
        await this.#gateway.startRelay(normalized);
      } else {
        this.#gateway.stopRelay();
      }
    }
    this.#publish();
    return this.status();
  }

  async createInvite(): Promise<PeerHostStatus> {
    await this.init();
    if (!this.#store.enabled) throw new Error("Turn on desktop sharing first.");
    if (!this.#gateway.listening) await this.#startGateway();
    if (this.#state !== "listening") return this.status();
    if (this.#store.relayUrl) {
      await this.#store.relayIdentity();
    }
    const hasLan = this.#hosts().length > 0 && this.#gateway.port() !== undefined;
    const hasRelay = Boolean(this.#store.relayUrl && this.#store.relayRoom);
    if (!hasLan && !hasRelay) {
      this.#errorMessage =
        "This computer has no reachable LAN address and no relay configured. Connect to a network or set a relay URL.";
      return this.status();
    }
    this.#errorMessage = undefined;
    await this.#store.keyPair();
    const opened = this.#invites.open();
    if (this.#expiryTimer) clearTimeout(this.#expiryTimer);
    this.#expiryTimer = setTimeout(
      () => this.#publish(),
      Math.max(50, opened.expiresAt - (this.#options.now?.() ?? Date.now()) + 50),
    );
    this.#expiryTimer.unref?.();
    this.#publish();
    return this.status();
  }

  async cancelInvite(): Promise<PeerHostStatus> {
    await this.init();
    this.#invites.close();
    if (this.#expiryTimer) {
      clearTimeout(this.#expiryTimer);
      this.#expiryTimer = undefined;
    }
    this.#publish();
    return this.status();
  }

  async approve(requestId: string, grant: PeerGrant): Promise<PeerHostStatus> {
    await this.init();
    await this.#gateway.approvePending(requestId, grant);
    return this.status();
  }

  async reject(requestId: string, reason?: string): Promise<PeerHostStatus> {
    await this.init();
    this.#gateway.rejectPending(requestId, reason);
    return this.status();
  }

  async updateGrant(peerId: string, grant: PeerGrant): Promise<PeerHostStatus> {
    await this.init();
    await this.#gateway.updateGrant(peerId, grant);
    return this.status();
  }

  async revoke(peerId: string): Promise<PeerHostStatus> {
    await this.init();
    await this.#gateway.revokePeer(peerId);
    return this.status();
  }

  async stop(): Promise<void> {
    await this.#stopGateway();
    this.#listeners.clear();
  }

  async #startGateway(): Promise<void> {
    if (this.#gateway.listening) return;
    this.#state = "starting";
    this.#errorMessage = undefined;
    this.#publish();
    try {
      const preferred = this.#options.preferredPort ?? this.#store.port ?? DEFAULT_PEER_PORT;
      const port = await this.#gateway.start({
        port: preferred,
        host: this.#options.bindHost ?? "0.0.0.0",
      });
      await this.#store.setPort(port);
      await this.#store.keyPair();
      this.#state = "listening";
      await this.#responder.start();
      if (this.#store.relayUrl) {
        await this.#store.relayIdentity();
        await this.#gateway.startRelay(this.#store.relayUrl);
      }
    } catch (error) {
      this.#state = "error";
      this.#errorMessage = `Desktop sharing could not start: ${error instanceof Error ? error.message : String(error)}`;
      this.#options.log?.("peer gateway failed to start", { error: String(error) });
    }
    this.#publish();
  }

  async #stopGateway(): Promise<void> {
    this.#invites.close();
    if (this.#expiryTimer) {
      clearTimeout(this.#expiryTimer);
      this.#expiryTimer = undefined;
    }
    this.#responder.stop();
    await this.#gateway.stop();
    this.#state = "off";
    this.#errorMessage = undefined;
    this.#publish();
  }

  #publish(): void {
    if (this.#listeners.size === 0) return;
    void this.status()
      .then((current) => {
        for (const listener of this.#listeners) listener(current);
      })
      .catch(() => undefined);
  }
}
