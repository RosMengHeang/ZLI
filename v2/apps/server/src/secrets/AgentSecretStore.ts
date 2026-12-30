import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";

import { SavedSecret, SECRET_TTL_MS, type SecretListResult } from "@zli-v2/contracts";
import * as z from "zod";

import { writeFileAtomic } from "../browser-tool/browserTool.js";
import { SecretBox } from "./SecretBox.js";

/** A refusal in words the person or the agent can act on. It never contains a secret's value. */
export class SecretError extends Error {}

const StoredSecret = SavedSecret.extend({ sealed: z.string() });
type StoredSecret = z.infer<typeof StoredSecret>;
/**
 * What is sealed: the value and its code, with where they belong, so ciphertext moved to another entry in the file
 * does not open, and reading the file does not give the code away.
 */
const Contents = z.object({ projectId: z.string(), name: z.string(), value: z.string(), code: z.string() });

const SWEEP_MS = 60 * 60 * 1000;

const KEYCHAIN_SLOW =
  "Your system keychain didn't answer when ZLI started, so ZLI can't save secrets safely. Restart ZLI, then try again.";
const NO_KEYCHAIN = "ZLI can't find a system keychain here, so it has no safe place to save secrets.";

/**
 * The secrets the person gave agents, one per name in each project, in a file beside the database. Values are only
 * ever written sealed: with no keychain key nothing is saved.
 */
export class AgentSecretStore {
  private secrets: StoredSecret[] = [];
  private writing: Promise<unknown> = Promise.resolve();
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly options: {
      path: string;
      box?: SecretBox;
      keychainSlow?: boolean;
      now?: () => number;
    },
  ) {}

  async load(): Promise<void> {
    try {
      const parsed = z
        .object({ secrets: z.array(z.unknown()) })
        .parse(JSON.parse(await readFile(this.options.path, "utf8")));
      this.secrets = parsed.secrets.flatMap((entry) => {
        const secret = StoredSecret.safeParse(entry);
        return secret.success && SecretBox.isSealed(secret.data.sealed) ? [secret.data] : [];
      });
    } catch {
      this.secrets = [];
    }
    await this.sweep().catch(() => undefined);
    this.timer = setInterval(() => void this.sweep().catch(() => undefined), SWEEP_MS);
    this.timer.unref();
  }

  close(): void {
    clearInterval(this.timer);
  }

  /** Why nothing can be saved here, or undefined when it can. */
  problem(): string | undefined {
    if (this.options.box) return undefined;
    return this.options.keychainSlow ? KEYCHAIN_SLOW : NO_KEYCHAIN;
  }

  list(projectId?: string): SecretListResult {
    const problem = this.problem();
    return {
      secrets: this.live()
        .filter((secret) => projectId === undefined || secret.projectId === projectId)
        .map(({ sealed: _sealed, ...secret }) => secret),
      ...(problem ? { problem } : {}),
    };
  }

  /** Saves a secret, in place of one with the same name in the project. */
  async save(input: {
    projectId: string;
    name: string;
    value: string;
    keep: boolean;
    envFile?: string | undefined;
  }): Promise<SavedSecret> {
    const { projectId, name, value } = input;
    const box = this.options.box;
    if (!box) throw new SecretError(this.problem() ?? NO_KEYCHAIN);
    const now = this.now();
    const saved: SavedSecret = {
      secretId: randomUUID(),
      projectId,
      name,
      savedAt: new Date(now).toISOString(),
      ...(input.keep ? {} : { expiresAt: new Date(now + SECRET_TTL_MS).toISOString() }),
      ...(input.envFile ? { envFile: input.envFile } : {}),
    };
    const sealed = box.seal(JSON.stringify({ projectId, name, value, code: randomBytes(16).toString("base64url") }));
    await this.change((secrets) => [
      ...secrets.filter((secret) => secret.projectId !== projectId || secret.name !== name),
      { ...saved, sealed },
    ]);
    return saved;
  }

  /** Saves a value beside what is there. The same value under the same name keeps its code, for another 24 hours. */
  async add(projectId: string, name: string, value: string): Promise<string> {
    for (let count = 1; ; count += 1) {
      const suffix = count === 1 ? "" : `_${count}`;
      const free = `${name.slice(0, 64 - suffix.length)}${suffix}`;
      const taken = this.live().find((secret) => secret.projectId === projectId && secret.name === free);
      if (!taken) await this.save({ projectId, name: free, value, keep: false });
      else if (this.valueOf(taken) !== value) continue;
      else if (taken.expiresAt) {
        const expiresAt = new Date(this.now() + SECRET_TTL_MS).toISOString();
        await this.change((secrets) =>
          secrets.map((secret) => (secret.secretId === taken.secretId ? { ...secret, expiresAt } : secret)),
        );
      }
      return this.ref(projectId, free);
    }
  }

  async remove(secretId: string): Promise<SecretListResult> {
    await this.change((secrets) => secrets.filter((secret) => secret.secretId !== secretId));
    return this.list();
  }

  /** Forgets the secrets of every other project. */
  async keepProjects(projectIds: ReadonlySet<string>): Promise<void> {
    if (this.secrets.some((secret) => !projectIds.has(secret.projectId)))
      await this.change((secrets) => secrets.filter((secret) => projectIds.has(secret.projectId)));
  }

  /** NAME:code for a saved secret. Only for a chat known to work in the project. */
  ref(projectId: string, name: string): string {
    const secret = this.live().find((entry) => entry.projectId === projectId && entry.name === name);
    if (!secret) throw new SecretError(`No secret called ${name} is saved for this project.`);
    return `${name}:${this.open(secret).code}`;
  }

  /** The secret for its exact code, in the project it is saved for. */
  read(projectId: string, ref: string): { secret: SavedSecret; value: string } {
    const split = ref.indexOf(":");
    const name = ref.slice(0, split);
    const code = Buffer.from(ref.slice(split + 1));
    for (const secret of this.live()) {
      if (secret.projectId !== projectId || secret.name !== name) continue;
      const contents = this.open(secret);
      const expected = Buffer.from(contents.code);
      if (expected.length === code.length && timingSafeEqual(expected, code))
        return { secret: SavedSecret.parse(secret), value: contents.value };
    }
    throw new SecretError(
      `That code for ${name} is wrong, replaced, expired, or for another project. Ask again with request_secret.`,
    );
  }

  /** The code of every saved secret that still opens, with the project it is for. */
  codes(): { projectId: string; code: string }[] {
    return this.live().flatMap((secret) => {
      try {
        return [{ projectId: secret.projectId, code: this.open(secret).code }];
      } catch {
        return [];
      }
    });
  }
  /** Undefined for one that no longer opens, which must not stop a new one from being saved. */
  private valueOf(secret: StoredSecret): string | undefined {
    try {
      return this.open(secret).value;
    } catch {
      return undefined;
    }
  }

  private open(secret: StoredSecret): z.infer<typeof Contents> {
    if (!this.options.box) throw new SecretError(this.problem() ?? NO_KEYCHAIN);
    const contents = Contents.safeParse(parseJson(this.options.box.open(secret.sealed)));
    if (!contents.success || contents.data.projectId !== secret.projectId || contents.data.name !== secret.name)
      throw new SecretError(
        `${secret.name} can't be opened on this computer any more. Ask for it again with request_secret and replace.`,
      );
    return contents.data;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private live(): StoredSecret[] {
    const now = this.now();
    return this.secrets.filter((secret) => !secret.expiresAt || Date.parse(secret.expiresAt) > now);
  }

  /** Takes expired secrets off the disk, not only out of the list. */
  private async sweep(): Promise<void> {
    if (this.live().length < this.secrets.length) await this.change((secrets) => secrets);
  }

  /** One change at a time; memory follows the file, so a failed write leaves both as they were. */
  private change(edit: (secrets: StoredSecret[]) => StoredSecret[]): Promise<void> {
    const work = this.writing.then(async () => {
      const next = edit(this.live());
      await writeFileAtomic(this.options.path, `${JSON.stringify({ secrets: next }, null, 2)}\n`, { mode: 0o600 });
      this.secrets = next;
    });
    this.writing = work.catch(() => undefined);
    return work;
  }
}

function parseJson(text: string | undefined): unknown {
  try {
    return text === undefined ? undefined : JSON.parse(text);
  } catch {
    return undefined;
  }
}
