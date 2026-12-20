import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { CloudProviderId } from "@zli-v2/contracts";
import * as z from "zod";

import type { KeychainCodec } from "../../security/secretsKey.js";
import { safeKeyHint } from "./redact.js";

const StoredEntry = z.object({
  sealed: z.string().min(1),
  hint: z.string().min(1),
});

const SecretFile = z.object({
  version: z.literal(1),
  keys: z.partialRecord(CloudProviderId, StoredEntry),
});

type SecretMap = Partial<Record<CloudProviderId, { sealed: string; hint: string }>>;

/**
 * Stores cloud provider API keys sealed by the OS keychain (Electron safeStorage). Refuses to write keys in
 * plaintext when no real keychain is available, and never returns raw keys to the renderer.
 */
export class CloudSecretStore {
  #keys: SecretMap;

  constructor(
    private readonly path: string,
    private readonly codec: KeychainCodec,
  ) {
    this.#keys = readSecrets(path);
  }

  hasKey(provider: CloudProviderId): boolean {
    return Boolean(this.#keys[provider]?.sealed);
  }

  keyHint(provider: CloudProviderId): string | undefined {
    return this.#keys[provider]?.hint;
  }

  async setKey(provider: CloudProviderId, apiKey: string): Promise<string> {
    const trimmed = apiKey.trim();
    if (!trimmed) throw new Error("API key cannot be empty.");
    if (this.codec.weak?.() || !(await this.codec.available().catch(() => false))) {
      throw new Error(
        "No OS keychain is available to seal this API key. ZLI refuses to save cloud API keys unencrypted.",
      );
    }
    const sealed = (await this.codec.encrypt(trimmed)).toString("base64");
    const hint = safeKeyHint(trimmed);
    const next: SecretMap = { ...this.#keys, [provider]: { sealed, hint } };
    await this.#save(next);
    return hint;
  }

  async getKey(provider: CloudProviderId): Promise<string | undefined> {
    const entry = this.#keys[provider];
    if (!entry) return undefined;
    if (this.codec.weak?.() || !(await this.codec.available().catch(() => false))) {
      throw new Error("The OS keychain is unavailable, so the saved cloud API key cannot be unlocked.");
    }
    return this.codec.decrypt(Buffer.from(entry.sealed, "base64"));
  }

  async clearKey(provider: CloudProviderId): Promise<void> {
    if (!this.#keys[provider]) return;
    const next: SecretMap = { ...this.#keys };
    delete next[provider];
    await this.#save(next);
  }

  async #save(keys: SecretMap): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = `${this.path}.tmp`;
    await writeFile(temporary, JSON.stringify({ version: 1, keys }, null, 2), { encoding: "utf8", mode: 0o600 });
    await rename(temporary, this.path);
    this.#keys = keys;
  }
}

function readSecrets(path: string): SecretMap {
  try {
    const parsed = SecretFile.safeParse(JSON.parse(readFileSync(path, "utf8")));
    return parsed.success ? (parsed.data.keys as SecretMap) : {};
  } catch {
    return {};
  }
}
