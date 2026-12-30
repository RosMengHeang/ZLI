import { randomUUID } from "node:crypto";

import {
  parseGitHubRepo,
  type SandboxPlan,
  type SandboxPlanSave,
  type SandboxProjectSetup,
  type SandboxSetup,
} from "@zli-v2/contracts";

import { envValues, hashCommands, ownCommands, readProjectFiles, suggestSetup } from "./detectSetup.js";
import type { SandboxConnectionStore } from "./SandboxConnectionStore.js";
import type { SandboxSetups } from "./SandboxSetups.js";

/** A project folder on this computer. */
export type LocalFolder = { projectId: string; name: string; path: string };

/** What a sandbox runs for one project, with its secrets opened. */
export type ProjectSpec = {
  /** The name its secrets file goes by on the machine. */
  key: string;
  repo?: string;
  packages: string[];
  commands: string[];
  websites?: string[];
  secrets: Record<string, string>;
  githubToken?: string;
};

type Unsaved = Pick<ProjectSpec, "packages" | "commands" | "secrets"> & { worked: boolean };

export type SandboxPlannerDeps = {
  setups: Pick<SandboxSetups, "setup" | "secrets" | "save">;
  connections: Pick<SandboxConnectionStore, "agreeToCommands">;
  folder(worktreeId: string): LocalFolder | undefined;
  /** The address of the folder's `origin`, or nothing when it has none. */
  remote(path: string): Promise<string | undefined>;
};

/** Suggests a project's setup from its own files, and keeps the one the person agreed to. */
export class SandboxPlanner {
  /** Setups of projects without a GitHub repository, which nothing but this computer's folder tells apart. */
  readonly #unsaved = new Map<string, Unsaved>();

  constructor(private readonly deps: SandboxPlannerDeps) {}

  async plan(worktreeId: string): Promise<SandboxPlan> {
    const folder = this.folder(worktreeId);
    const [repo, files] = await Promise.all([this.#repo(folder), readProjectFiles(folder.path)]);
    const saved: SandboxSetup | undefined = repo ? this.deps.setups.setup(repo) : undefined;
    const unsaved = repo ? undefined : this.#unsaved.get(folder.projectId);
    const setup = saved
      ? {
          packages: saved.packages,
          commands: saved.commands,
          secretNames: saved.secretNames,
          worked: saved.worked === true,
        }
      : unsaved && {
          packages: unsaved.packages,
          commands: unsaved.commands,
          secretNames: Object.keys(unsaved.secrets).sort(),
          worked: unsaved.worked,
        };
    return { ...(repo ? { repo } : {}), suggestion: suggestSetup(files), ...(setup ? { setup } : {}) };
  }

  async save({ worktreeId, setup }: SandboxPlanSave): Promise<SandboxPlan> {
    const folder = this.folder(worktreeId);
    const [repo, files] = await Promise.all([this.#repo(folder), readProjectFiles(folder.path)]);
    const values = envValues(files);
    const secrets = setup.secrets.flatMap(({ name, value, fromEnvFile }) => {
      const given = value || (fromEnvFile ? values.get(name) : undefined);
      return [given ? { name, value: given } : { name }];
    });
    if (repo) {
      const before = this.deps.setups.setup(repo);
      await this.deps.setups.save({
        repo,
        packages: setup.packages,
        commands: setup.commands,
        ...(before?.websites ? { websites: before.websites } : {}),
        // A name nobody gave a value to is left out; the project may not need it.
        secrets: secrets.filter((entry) => "value" in entry || before?.secretNames.includes(entry.name)),
      });
    } else this.#unsaved.set(folder.projectId, this.#keep(folder.projectId, setup, secrets));
    // The window showed these commands above the button that got us here.
    const own = ownCommands(files);
    if (own.length > 0) await this.deps.connections.agreeToCommands(hashCommands(own));
    return this.plan(worktreeId);
  }

  /** What to run on a sandbox for this folder. Without an agreed setup nothing extra runs. */
  async spec(worktreeId: string): Promise<ProjectSpec> {
    const folder = this.folder(worktreeId);
    const repo = await this.#repo(folder);
    const saved = repo ? this.deps.setups.setup(repo) : undefined;
    if (repo && saved) {
      const { values, token } = await this.deps.setups.secrets(repo);
      return {
        key: repo,
        repo,
        packages: saved.packages,
        commands: saved.commands,
        ...(saved.websites ? { websites: saved.websites } : {}),
        secrets: values,
        ...(token ? { githubToken: token } : {}),
      };
    }
    const slug = folder.name.toLowerCase().replace(/[^a-z0-9._-]+/gu, "-") || randomUUID();
    const { packages = [], commands = [], secrets = {} } = this.#unsaved.get(folder.projectId) ?? {};
    return { key: `local/${slug}`, ...(repo ? { repo } : {}), packages, commands, secrets };
  }

  worked(worktreeId: string): void {
    const unsaved = this.#unsaved.get(this.folder(worktreeId).projectId);
    if (unsaved) unsaved.worked = true;
  }

  folder(worktreeId: string): LocalFolder {
    const folder = this.deps.folder(worktreeId);
    if (!folder) throw new Error("ZLI cannot find this project's folder any more.");
    return folder;
  }

  #keep(projectId: string, setup: SandboxProjectSetup, given: readonly { name: string; value?: string }[]): Unsaved {
    const before = this.#unsaved.get(projectId)?.secrets ?? {};
    const secrets: Record<string, string> = {};
    for (const { name, value } of given) {
      const kept = value ?? before[name];
      if (kept) secrets[name] = kept;
    }
    return { packages: setup.packages, commands: setup.commands, secrets, worked: false };
  }

  async #repo(folder: LocalFolder): Promise<string | undefined> {
    const remote = await this.deps.remote(folder.path).catch(() => undefined);
    if (!remote) return undefined;
    // An address can carry a sign-in before the host, which is not part of the repository's name.
    const address = remote
      .replace(/^(https?:\/\/)[^/@]*@/iu, "$1")
      .replace(/^ssh:\/\/git@/iu, "git@")
      .replace(/^git@github\.com\//iu, "git@github.com:");
    return /github\.com[/:]/iu.test(address) ? parseGitHubRepo(address) : undefined;
  }
}
