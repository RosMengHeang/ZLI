import { readFile } from "node:fs/promises";

import { PeerGrant, PeerHostPlatform } from "@zli-v2/contracts";
import {
  generateKeyPair,
  type KeyPair,
  keyPairFromSecret,
  normalizeRelayUrl,
  type RandomBytes,
  toBase64Url,
} from "@zli-v2/remote-protocol";
import * as z from "zod";

import type { SecretCodec } from "../../remote/MobileAccessStore.js";
import { writeJsonFile } from "../../storage/writeJsonFile.js";

const StoredPeer = z.object({
  peerId: z.string().min(1).max(100),
  name: z.string().min(1).max(80),
  platform: PeerHostPlatform,
  /** The peer desktop's long-lived X25519 public key. */
  publicKey: z.string().min(1).max(100),
  /** SHA-256 of the peer's credential, base64url. */
  credentialHash: z.string().min(1).max(100),
  grant: PeerGrant,
  pairedAt: z.string().datetime({ offset: true }),
  lastSeenAt: z.string().datetime({ offset: true }).optional(),
});
export type StoredPeer = z.infer<typeof StoredPeer>;

const StoredPeerHostSettings = z.object({
  enabled: z.boolean().default(false),
  port: z.number().int().min(1).max(65_535).optional(),
  relayUrl: z.string().max(512).optional(),
  relayRoom: z.string().min(16).max(64).optional(),
  relayHostToken: z.string().min(1).max(4_000).optional(),
  hostKey: z.string().min(1).max(4_000).optional(),
  peers: z.array(StoredPeer).max(100).default([]),
});
type StoredPeerHostSettings = z.infer<typeof StoredPeerHostSettings>;

const MAX_PEERS = 25;

/**
 * Host-side ZLI-to-ZLI sharing store: whether sharing is enabled, LAN port, optional E2E relay config,
 * host long-lived X25519 keypair, and paired desktop peers with their host-enforced grants.
 */
export class PeerHostStore {
  #settings: StoredPeerHostSettings = { enabled: false, peers: [] };
  #keyPair: KeyPair | undefined;
  #relayHostToken: string | undefined;
  #writing: Promise<void> = Promise.resolve();

  constructor(
    private readonly path: string,
    private readonly codec: SecretCodec,
    private readonly random: RandomBytes,
  ) {}

  async load(): Promise<void> {
    try {
      this.#settings = StoredPeerHostSettings.parse(JSON.parse(await readFile(this.path, "utf8")));
    } catch {
      this.#settings = { enabled: false, peers: [] };
    }
    this.#keyPair = undefined;
    this.#relayHostToken = undefined;
    if (this.#settings.hostKey) {
      try {
        this.#keyPair = keyPairFromSecret(this.codec.open(this.#settings.hostKey));
      } catch {
        // Peers paired with a lost host key can never complete Noise-KK again.
        this.#settings = { ...this.#settings, hostKey: undefined, peers: [] };
      }
    }
    if (this.#settings.relayHostToken) {
      try {
        this.#relayHostToken = toBase64Url(this.codec.open(this.#settings.relayHostToken));
      } catch {
        this.#settings = { ...this.#settings, relayRoom: undefined, relayHostToken: undefined };
      }
    }
  }

  get enabled(): boolean {
    return this.#settings.enabled;
  }

  get port(): number | undefined {
    return this.#settings.port;
  }

  get relayUrl(): string | undefined {
    return this.#settings.relayUrl;
  }

  get relayRoom(): string | undefined {
    return this.#settings.relayRoom;
  }

  peers(): StoredPeer[] {
    return this.#settings.peers.map((peer) => structuredClone(peer));
  }

  peer(peerId: string): StoredPeer | undefined {
    const found = this.#settings.peers.find((candidate) => candidate.peerId === peerId);
    return found ? structuredClone(found) : undefined;
  }

  async keyPair(): Promise<KeyPair> {
    if (this.#keyPair) return this.#keyPair;
    const pair = generateKeyPair(this.random);
    this.#keyPair = pair;
    await this.#save({ ...this.#settings, hostKey: this.codec.seal(pair.secretKey) });
    return pair;
  }

  async relayIdentity(): Promise<{ roomId: string; hostToken: string }> {
    if (this.#settings.relayRoom && this.#relayHostToken) {
      return { roomId: this.#settings.relayRoom, hostToken: this.#relayHostToken };
    }
    const roomId = toBase64Url(this.random(24));
    const tokenBytes = this.random(32);
    const hostToken = toBase64Url(tokenBytes);
    this.#relayHostToken = hostToken;
    await this.#save({
      ...this.#settings,
      relayRoom: roomId,
      relayHostToken: this.codec.seal(tokenBytes),
    });
    return { roomId, hostToken };
  }

  async setEnabled(enabled: boolean): Promise<void> {
    if (this.#settings.enabled === enabled) return;
    await this.#save({ ...this.#settings, enabled });
  }

  async setPort(port: number): Promise<void> {
    if (this.#settings.port === port) return;
    await this.#save({ ...this.#settings, port });
  }

  async setRelayUrl(rawUrl: string | null): Promise<string | undefined> {
    if (rawUrl === null || rawUrl.trim() === "") {
      if (this.#settings.relayUrl === undefined) return undefined;
      const { relayUrl: _old, ...rest } = this.#settings;
      await this.#save(rest);
      return undefined;
    }
    const normalized = normalizeRelayUrl(rawUrl);
    if (this.#settings.relayUrl === normalized) return normalized;
    await this.#save({ ...this.#settings, relayUrl: normalized });
    return normalized;
  }

  async addPeer(peer: StoredPeer): Promise<void> {
    const parsed = StoredPeer.parse(peer);
    const peers = [...this.#settings.peers.filter((entry) => entry.peerId !== parsed.peerId), parsed];
    await this.#save({ ...this.#settings, peers: peers.slice(-MAX_PEERS) });
  }

  async updateGrant(peerId: string, grant: PeerGrant): Promise<boolean> {
    const parsed = PeerGrant.parse(grant);
    if (!this.#settings.peers.some((entry) => entry.peerId === peerId)) return false;
    const peers = this.#settings.peers.map((entry) => (entry.peerId === peerId ? { ...entry, grant: parsed } : entry));
    await this.#save({ ...this.#settings, peers });
    return true;
  }

  async removePeer(peerId: string): Promise<boolean> {
    const peers = this.#settings.peers.filter((entry) => entry.peerId !== peerId);
    if (peers.length === this.#settings.peers.length) return false;
    await this.#save({ ...this.#settings, peers });
    return true;
  }

  async touchPeer(peerId: string, seenAt: string): Promise<void> {
    if (!this.#settings.peers.some((entry) => entry.peerId === peerId)) return;
    const peers = this.#settings.peers.map((entry) =>
      entry.peerId === peerId ? { ...entry, lastSeenAt: seenAt } : entry,
    );
    await this.#save({ ...this.#settings, peers });
  }

  async settled(): Promise<void> {
    await this.#writing;
  }

  async #save(next: StoredPeerHostSettings): Promise<void> {
    this.#settings = next;
    const snapshot = structuredClone(next);
    const write = this.#writing.then(() => writeJsonFile(this.path, snapshot, { mode: 0o600 }));
    this.#writing = write.catch(() => undefined);
    await write;
  }
}
