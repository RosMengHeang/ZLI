import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import {
  CloudProviderId,
  SandboxAgent,
  type SandboxConnections,
  SandboxCopy,
  type SandboxSignInSave,
} from "@zli-v2/contracts";
import * as z from "zod";

import type { KeychainCodec } from "../../security/secretsKey.js";

const Sealed = z.object({ sealed: z.string().min(1), hint: z.string().min(1) });
const ConnectionFile = z.object({
  version: z.literal(1),
  provider: CloudProviderId.optional(),
  signIns: z.partialRecord(SandboxAgent, Sealed),
  github: Sealed.extend({ login: z.string().min(1) }).optional(),
  keepCopies: z.boolean(),
  copies: z.array(SandboxCopy),
  /** Services the person agreed to make machines on, which ZLI asks once for each. */
  agreed: z.array(CloudProviderId),
  /** Hashes of zli.json commands the person saw and agreed to run on sandboxes. */
  commands: z.array(z.string()),
});
type ConnectionFile = z.infer<typeof ConnectionFile>;

const EMPTY: ConnectionFile = { version: 1, signIns: {}, keepCopies: true, copies: [], agreed: [], commands: [] };
const MAX_COMMANDS = 200;

/** What every new sandbox gets: the service, agent sign-ins, and a GitHub token, sealed by the system keychain. */
export class SandboxConnectionStore {
  #file: ConnectionFile;
  #saving: Promise<void> = Promise.resolve();

  constructor(
    private readonly path: string,
    private readonly codec: KeychainCodec,
  ) {
    this.#file = read(path);
  }

  shown(): SandboxConnections {
    const { provider, signIns, github, keepCopies, copies } = this.#file;
    return {
      ...(provider ? { provider } : {}),
      signIns: SandboxAgent.options.flatMap((agent) => {
        const saved = signIns[agent];
        return saved ? [{ agent, hint: saved.hint }] : [];
      }),
      ...(github ? { github: { hint: github.hint, login: github.login } } : {}),
      keepCopies,
      copies,
    };
  }

  async setProvider(provider: CloudProviderId): Promise<void> {
    await this.#change((file) => ({ ...file, provider }));
  }

  async saveSignIn({ agent, secret }: SandboxSignInSave): Promise<void> {
    const saved = await this.#seal(secret);
    await this.#change((file) => ({ ...file, signIns: { ...file.signIns, [agent]: saved } }));
  }

  async removeSignIn(agent: SandboxAgent): Promise<void> {
    await this.#change((file) => {
      const { [agent]: _removed, ...signIns } = file.signIns;
      return { ...file, signIns };
    });
  }

  async signIn(agent: SandboxAgent): Promise<string | undefined> {
    const saved = this.#file.signIns[agent];
    return saved && this.#open(saved.sealed);
  }

  async setGitHub(token: string | undefined, login = ""): Promise<void> {
    const github = token ? { ...(await this.#seal(token)), login } : undefined;
    await this.#change(({ github: _before, ...file }) => (github ? { ...file, github } : file));
  }

  async gitHubToken(): Promise<string | undefined> {
    const saved = this.#file.github;
    return saved && this.#open(saved.sealed);
  }

  async setKeepCopies(keepCopies: boolean): Promise<void> {
    await this.#change((file) => ({ ...file, keepCopies }));
  }

  copyFor(provider: CloudProviderId, agent: SandboxAgent | undefined): SandboxCopy | undefined {
    if (!this.#file.keepCopies) return undefined;
    return this.#file.copies.find((copy) => copy.provider === provider && copy.agent === agent);
  }

  async addCopy(copy: SandboxCopy): Promise<void> {
    await this.#change((file) => ({ ...file, copies: [...file.copies, copy] }));
  }

  async removeCopy(copy: Pick<SandboxCopy, "provider" | "copyId">): Promise<void> {
    await this.#change((file) => ({
      ...file,
      copies: file.copies.filter((other) => other.provider !== copy.provider || other.copyId !== copy.copyId),
    }));
  }

  hasAgreed(provider: CloudProviderId): boolean {
    return this.#file.agreed.includes(provider);
  }

  async agree(provider: CloudProviderId): Promise<void> {
    if (this.hasAgreed(provider)) return;
    await this.#change((file) => ({ ...file, agreed: [...file.agreed, provider] }));
  }

  knowsCommands(hash: string): boolean {
    return this.#file.commands.includes(hash);
  }

  async agreeToCommands(hash: string): Promise<void> {
    if (this.knowsCommands(hash)) return;
    await this.#change((file) => ({ ...file, commands: [...file.commands, hash].slice(-MAX_COMMANDS) }));
  }

  async #ready(): Promise<boolean> {
    return !this.codec.weak?.() && (await this.codec.available().catch(() => false));
  }

  async #seal(value: string): Promise<{ sealed: string; hint: string }> {
    if (!(await this.#ready()))
      throw new Error("This computer has no system keychain to protect sign-ins, so ZLI does not save them.");
    return { sealed: (await this.codec.encrypt(value)).toString("base64"), hint: `ends in ${value.slice(-4)}` };
  }

  async #open(sealed: string): Promise<string> {
    if (!(await this.#ready())) throw new Error("The system keychain is locked, so the saved sign-ins cannot be read.");
    return this.codec.decrypt(Buffer.from(sealed, "base64"));
  }

  #change(change: (file: ConnectionFile) => ConnectionFile): Promise<void> {
    const run = this.#saving.then(async () => {
      const next = change(this.#file);
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
      const temporary = `${this.path}.tmp`;
      await writeFile(temporary, JSON.stringify(next, null, 2), { encoding: "utf8", mode: 0o600 });
      await rename(temporary, this.path);
      this.#file = next;
    });
    this.#saving = run.catch(() => undefined);
    return run;
  }
}

function read(path: string): ConnectionFile {
  try {
    const parsed = ConnectionFile.safeParse(JSON.parse(readFileSync(path, "utf8")));
    if (parsed.success) return parsed.data;
  } catch {
    // Missing on first use.
  }
  return EMPTY;
}
