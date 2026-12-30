import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import {
  GitHubRepoName,
  MachineId,
  SandboxPackage,
  SandboxSecretName,
  type SandboxSetup,
  type SandboxSetupSave,
  SandboxWebsite,
} from "@zli-v2/contracts";
import * as z from "zod";

import type { KeychainCodec } from "../../security/secretsKey.js";

const Sealed = z.string().min(1);
const StoredSetup = z.object({
  repo: GitHubRepoName,
  packages: z.array(SandboxPackage),
  commands: z.array(z.string()),
  websites: z.array(SandboxWebsite).optional(),
  secrets: z.record(SandboxSecretName, Sealed),
  token: Sealed.optional(),
  worked: z.boolean().optional(),
});
type StoredSetup = z.infer<typeof StoredSetup>;

const StoredMachine = z.object({
  repo: GitHubRepoName,
  /** Set while ZLI has limited this machine's websites. */
  websites: z.array(SandboxWebsite).optional(),
  /** Set while git on this machine is signed in with a token ZLI put there. */
  github: z.boolean().optional(),
  outcome: z.enum(["done", "failed"]).optional(),
});
export type SetupMachine = z.infer<typeof StoredMachine>;

const SetupFile = z.object({
  version: z.literal(1),
  setups: z.array(StoredSetup),
  machines: z.record(MachineId, StoredMachine),
});
type SetupFile = z.infer<typeof SetupFile>;

export type SetupSecrets = { values: Record<string, string>; token: string | undefined };

/** Setups by repository, with every secret value sealed by the system keychain and never sent to the window. */
export class SandboxSetupStore {
  #file: SetupFile;
  #saving: Promise<void> = Promise.resolve();

  constructor(
    private readonly path: string,
    private readonly codec: KeychainCodec,
  ) {
    this.#file = read(path);
  }

  list(): SandboxSetup[] {
    return this.#file.setups.map(shown);
  }

  get(repo: string): SandboxSetup | undefined {
    const found = this.#find(repo);
    return found && shown(found);
  }

  machine(machineId: string): SetupMachine | undefined {
    return this.#file.machines[machineId as MachineId];
  }

  async save(input: SandboxSetupSave): Promise<SandboxSetup> {
    const before = this.#find(input.repo);
    const secrets: Record<string, string> = {};
    for (const { name, value } of input.secrets) {
      const sealed = value === undefined ? before?.secrets[name] : await this.#seal(value);
      if (!sealed) throw new Error(`Write a value for ${name}.`);
      secrets[name] = sealed;
    }
    const token =
      input.githubToken === undefined
        ? before?.token
        : input.githubToken
          ? await this.#seal(input.githubToken)
          : undefined;
    const next: StoredSetup = {
      repo: input.repo,
      packages: input.packages,
      commands: input.commands,
      ...(input.websites ? { websites: input.websites } : {}),
      secrets,
      ...(token ? { token } : {}),
    };
    await this.#change((file) => {
      const others = file.setups.filter((setup) => !same(setup.repo, input.repo));
      return { ...file, setups: [...others, next].sort((a, b) => a.repo.localeCompare(b.repo)) };
    });
    return shown(next);
  }

  /** Notes that a setup ran to the end. */
  async setWorked(repo: string): Promise<void> {
    if (!this.#find(repo) || this.#find(repo)?.worked) return;
    await this.#change((file) => ({
      ...file,
      setups: file.setups.map((setup) => (same(setup.repo, repo) ? { ...setup, worked: true } : setup)),
    }));
  }

  async remove(repo: string): Promise<void> {
    await this.#change((file) => ({ ...file, setups: file.setups.filter((setup) => !same(setup.repo, repo)) }));
  }

  /** The opened secrets, for the one moment they are sent to the person's machine. */
  async secrets(repo: string): Promise<SetupSecrets> {
    const found = this.#find(repo);
    if (!found) throw new Error(`There is no saved setup for ${repo}.`);
    const values: Record<string, string> = {};
    for (const [name, sealed] of Object.entries(found.secrets)) values[name] = await this.#open(sealed);
    return { values, token: found.token ? await this.#open(found.token) : undefined };
  }

  async setMachine(machineId: string, machine: SetupMachine | undefined): Promise<void> {
    if (!machine && !this.machine(machineId)) return;
    await this.#change((file) => {
      const machines = { ...file.machines };
      if (machine) machines[machineId as MachineId] = machine;
      else delete machines[machineId as MachineId];
      return { ...file, machines };
    });
  }

  #find(repo: string): StoredSetup | undefined {
    return this.#file.setups.find((setup) => same(setup.repo, repo));
  }

  async #ready(): Promise<boolean> {
    return !this.codec.weak?.() && (await this.codec.available().catch(() => false));
  }

  async #seal(value: string): Promise<string> {
    if (!(await this.#ready())) {
      throw new Error("This computer has no system keychain to protect secrets, so ZLI does not save them.");
    }
    return (await this.codec.encrypt(value)).toString("base64");
  }

  async #open(sealed: string): Promise<string> {
    if (!(await this.#ready())) throw new Error("The system keychain is locked, so the saved secrets cannot be read.");
    return this.codec.decrypt(Buffer.from(sealed, "base64"));
  }

  #change(change: (file: SetupFile) => SetupFile): Promise<void> {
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

/** GitHub does not tell upper case from lower case in repository names. */
function same(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function shown(setup: StoredSetup): SandboxSetup {
  const { secrets, token, ...rest } = setup;
  return { ...rest, secretNames: Object.keys(secrets).sort(), hasGitHubToken: token !== undefined };
}

function read(path: string): SetupFile {
  try {
    const parsed = SetupFile.safeParse(JSON.parse(readFileSync(path, "utf8")));
    if (parsed.success) return parsed.data;
  } catch {
    // Missing on first use.
  }
  return { version: 1, setups: [], machines: {} };
}
