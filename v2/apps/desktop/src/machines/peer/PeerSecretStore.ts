import { readFile } from "node:fs/promises";

import {
  fromBase64Url,
  generateKeyPair,
  type KeyPair,
  keyPairFromSecret,
  type RandomBytes,
  toBase64Url,
} from "@zli-v2/remote-protocol";
import * as z from "zod";

import type { SecretCodec } from "../../remote/MobileAccessStore.js";
import { writeJsonFile } from "../../storage/writeJsonFile.js";

const StoredClientSecrets = z.object({
  version: z.literal(1),
  clientKey: z.string().min(1).max(4_000).optional(),
  credentials: z.record(z.string(), z.string().min(1).max(4_000)).default({}),
});
type StoredClientSecrets = z.infer<typeof StoredClientSecrets>;

/**
 * Client-side secrets for paired ZLI desktop peers: this desktop's long-lived X25519 key pair and per-host
 * peer credentials. Sealed at rest with the OS keychain via SecretCodec; never written to machines.json.
 */
export class PeerSecretStore {
  #data: StoredClientSecrets = { version: 1, credentials: {} };
  #keyPair: KeyPair | undefined;
  #loaded = false;
  #writing: Promise<void> = Promise.resolve();

  constructor(
    private readonly path: string,
    private readonly codec: SecretCodec,
    private readonly random: RandomBytes,
  ) {}

  async load(): Promise<void> {
    if (this.#loaded) return;
    this.#loaded = true;
    try {
      this.#data = StoredClientSecrets.parse(JSON.parse(await readFile(this.path, "utf8")));
    } catch {
      this.#data = { version: 1, credentials: {} };
    }
    this.#keyPair = undefined;
    if (this.#data.clientKey) {
      try {
        this.#keyPair = keyPairFromSecret(this.codec.open(this.#data.clientKey));
      } catch {
        // Keychain reset invalidated both the client static key and saved credentials.
        this.#data = { version: 1, credentials: {} };
      }
    }
  }

  async keyPair(): Promise<KeyPair> {
    await this.load();
    if (this.#keyPair) return this.#keyPair;
    const pair = generateKeyPair(this.random);
    this.#keyPair = pair;
    await this.#save({ ...this.#data, clientKey: this.codec.seal(pair.secretKey) });
    return pair;
  }

  async setCredential(peerId: string, credentialBase64Url: string): Promise<void> {
    await this.load();
    const bytes = fromBase64Url(credentialBase64Url);
    const sealed = this.codec.seal(bytes);
    await this.#save({
      ...this.#data,
      credentials: { ...this.#data.credentials, [peerId]: sealed },
    });
  }

  async getCredential(peerId: string): Promise<Uint8Array | undefined> {
    await this.load();
    const sealed = this.#data.credentials[peerId];
    if (!sealed) return undefined;
    try {
      return this.codec.open(sealed);
    } catch {
      return undefined;
    }
  }

  async removeCredential(peerId: string): Promise<void> {
    await this.load();
    if (!(peerId in this.#data.credentials)) return;
    const next = { ...this.#data.credentials };
    delete next[peerId];
    await this.#save({ ...this.#data, credentials: next });
  }

  async settled(): Promise<void> {
    await this.#writing;
  }

  async #save(next: StoredClientSecrets): Promise<void> {
    this.#data = next;
    const snapshot = structuredClone(next);
    const write = this.#writing.then(() => writeJsonFile(this.path, snapshot, { mode: 0o600 }));
    this.#writing = write.catch(() => undefined);
    await write;
  }
}

export function encodeCredential(bytes: Uint8Array): string {
  return toBase64Url(bytes);
}
