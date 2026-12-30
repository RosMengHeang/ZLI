import { randomUUID } from "node:crypto";

import {
  type CloudProviderId,
  GitHubRepoName,
  type MachineId,
  RpcRequest,
  type RpcResponse,
  RUNTIME_PROTOCOL_VERSION,
  type RuntimeProjection,
  SANDBOX_BASE_WEBSITES,
  type SandboxAwakeState,
  type SandboxSetup,
  type SandboxSetupRun,
  type SandboxSetupSave,
  type SandboxSetupStep,
  type SandboxStatus,
  sandboxAbilities,
} from "@zli-v2/contracts";

import type { FetchLike } from "../cloud/CloudProvider.js";
import type { RunResult } from "../sshProcess.js";
import { checkGitHubAccess } from "./github.js";
import type { SandboxSetupStore, SetupMachine, SetupSecrets } from "./SandboxSetupStore.js";
import {
  cloneScript,
  commandsScript,
  gitHubScript,
  gitHubSignOutScript,
  packagesScript,
  scriptOutcome,
  secretsScript,
} from "./setupScripts.js";

const MINUTE = 60_000;

/** What setting up needs of a machine. */
export type SetupMachineLink = {
  provider: CloudProviderId;
  label: string;
  runScript(script: string, timeoutMs: number): Promise<RunResult>;
  command(request: RpcRequest): Promise<RpcResponse>;
  projection(): RuntimeProjection | undefined;
  /** Stops ZLI on the machine, does the work given, starts it, and connects again. */
  restart(whileStopped?: () => Promise<void>): Promise<void>;
};

export type SandboxSetupsDeps = {
  store: SandboxSetupStore;
  fetch: FetchLike;
  machine(machineId: string): SetupMachineLink | undefined;
  setWebsites(machineId: string, domains: readonly string[] | undefined): Promise<void>;
  awake(machineId: string): SandboxAwakeState | undefined;
  /** Keeps the machine awake while its setup runs. */
  busy(machineId: string, busy: boolean): void;
  changed(status: SandboxStatus): void;
};

/** Saved setups, and running them on a machine: GitHub, the project, packages, secrets, commands, and websites. */
export class SandboxSetups {
  readonly #runs = new Map<string, SandboxSetupRun>();
  readonly #wanted = new Set<string>();

  constructor(private readonly deps: SandboxSetupsDeps) {}

  setup(repo: string): SandboxSetup | undefined {
    return this.deps.store.get(repo);
  }

  /** The opened secrets of a saved setup, for sending them to the person's machine. */
  secrets(repo: string): Promise<SetupSecrets> {
    return this.deps.store.secrets(repo);
  }

  /** Notes what a new sandbox got, so its status and a later setup know about it. */
  async record(machineId: string, given: SetupMachine): Promise<void> {
    await this.deps.store.setMachine(machineId, given);
    if (given.outcome === "done") await this.deps.store.setWorked(given.repo);
    this.refresh(machineId);
  }

  list(): SandboxSetup[] {
    return this.deps.store.list();
  }

  async save(input: SandboxSetupSave): Promise<SandboxSetup> {
    // The token is checked before anything is saved, so a mistake shows next to the field and not halfway through.
    const access = input.githubToken
      ? await checkGitHubAccess(this.deps.fetch, input.githubToken, input.repo)
      : undefined;
    return this.deps.store.save(access ? { ...input, repo: GitHubRepoName.parse(access.repo) } : input);
  }

  async remove(repo: string): Promise<void> {
    await this.deps.store.remove(repo);
  }

  status(machineId: string): SandboxStatus {
    const saved = this.deps.store.machine(machineId);
    const run = this.#runs.get(machineId);
    const awake = this.deps.awake(machineId);
    const repo = run?.repo ?? saved?.repo;
    return {
      machineId: machineId as MachineId,
      ...(repo ? { repo } : {}),
      ...(saved?.websites ? { websites: saved.websites } : {}),
      ...(run ? { run } : {}),
      ...(awake ? { awake } : {}),
      wanted: this.#wanted.has(machineId),
    };
  }

  /** Asks for the setup window to open the next time the machine is shown, or says it was seen. */
  want(machineId: string, wanted: boolean): void {
    if (this.#wanted.has(machineId) === wanted) return;
    if (wanted) this.#wanted.add(machineId);
    else this.#wanted.delete(machineId);
    this.refresh(machineId);
  }

  refresh(machineId: string): void {
    this.deps.changed(this.status(machineId));
  }

  async forget(machineId: string): Promise<void> {
    this.#runs.delete(machineId);
    this.#wanted.delete(machineId);
    await this.deps.store.setMachine(machineId, undefined);
  }

  /** Runs a saved setup. Every step can be repeated safely, so trying again starts from the top. */
  async apply(machineId: string, repo: string, options: { anyWebsite?: boolean } = {}): Promise<SandboxStatus> {
    if (this.#runs.get(machineId)?.state === "running") throw new Error("Setup is already running on this machine.");
    const setup = this.deps.store.get(repo);
    if (!setup) throw new Error(`There is no saved setup for ${repo}.`);
    const machine = this.#machine(machineId);
    const abilities = sandboxAbilities(machine.provider);
    const before = this.deps.store.machine(machineId);
    if (setup.websites && !abilities.websites && !options.anyWebsite) {
      throw new Error("This service cannot limit websites. Allow any website on this machine, or use another service.");
    }
    const websites = abilities.websites ? setup.websites : undefined;
    let github = before?.github === true;
    const changesWebsites = websites !== undefined || before?.websites !== undefined;
    const steps: SandboxSetupStep[] = [
      ...(setup.hasGitHubToken ? (["github"] as const) : github ? (["signout"] as const) : []),
      "project",
      ...(setup.packages.length > 0 ? (["packages"] as const) : []),
      // Runs without secrets too, since a setup that had some may have lost them.
      ...(setup.secretNames.length > 0 || before ? (["secrets"] as const) : []),
      ...(setup.commands.length > 0 ? (["commands"] as const) : []),
      ...(changesWebsites ? (["websites"] as const) : []),
    ];
    let restartNeeded = false;
    const report = (step: SandboxSetupStep, state: SandboxSetupRun["state"], message?: string) => {
      this.#runs.set(machineId, {
        repo: setup.repo,
        steps,
        step,
        state,
        ...(message ? { message: message.slice(0, 4_000) } : {}),
        ...(restartNeeded ? { restartNeeded } : {}),
      });
      this.refresh(machineId);
    };
    let step = steps[0] ?? "project";
    let hidden: string[] = [];
    report(step, "running");
    this.deps.busy(machineId, true);
    try {
      const secrets = await this.deps.store.secrets(setup.repo);
      hidden = [secrets.token, ...Object.values(secrets.values)].filter((value): value is string => !!value);
      let folder = "";
      for (step of steps) {
        report(step, "running");
        if (step === "github" && secrets.token) {
          const access = await checkGitHubAccess(this.deps.fetch, secrets.token, setup.repo);
          // Written first, so a sign-in left by a run that was cut off is still known and can be removed.
          github = true;
          await this.deps.store.setMachine(machineId, { repo: setup.repo, ...before, github });
          await runStep(machine, gitHubScript({ token: secrets.token, ...access }), 5 * MINUTE);
        } else if (step === "signout") {
          await runStep(machine, gitHubSignOutScript(), 2 * MINUTE);
          github = false;
        } else if (step === "project") {
          folder = await runStep(machine, cloneScript(setup.repo), 20 * MINUTE);
          await register(machine, folder);
        } else if (step === "packages") {
          await runStep(machine, packagesScript(setup.packages), 20 * MINUTE);
        } else if (step === "secrets") {
          const outcome = await runStep(machine, secretsScript(setup.repo, secrets.values), MINUTE);
          if (outcome === "changed") {
            if (isWorking(machine.projection())) restartNeeded = true;
            else await machine.restart();
          }
        } else if (step === "commands") {
          await runStep(machine, commandsScript(setup.repo, folder, setup.commands), 45 * MINUTE);
        } else if (step === "websites") {
          await this.deps.setWebsites(machineId, websites && [...new Set([...SANDBOX_BASE_WEBSITES, ...websites])]);
        }
      }
      await this.deps.store.setMachine(machineId, {
        repo: setup.repo,
        ...(websites ? { websites } : {}),
        ...(github ? { github } : {}),
        outcome: "done",
      });
      await this.deps.store.setWorked(setup.repo);
      report(step, "done");
    } catch (error) {
      const message = hide(error instanceof Error ? error.message : String(error), hidden);
      await this.deps.store
        .setMachine(machineId, {
          repo: setup.repo,
          ...(before?.websites ? { websites: before.websites } : {}),
          ...(github ? { github } : {}),
          outcome: "failed",
        })
        .catch(() => undefined);
      report(step, "failed", message);
    } finally {
      this.deps.busy(machineId, false);
    }
    return this.status(machineId);
  }

  #machine(machineId: string): SetupMachineLink {
    const machine = this.deps.machine(machineId);
    if (!machine) throw new Error("Connect to this machine first.");
    return machine;
  }
}

export function isWorking(projection: RuntimeProjection | undefined): boolean {
  return (projection?.threads ?? []).some((thread) => thread.status === "working" || thread.status === "starting");
}

export async function runStep(
  machine: Pick<SetupMachineLink, "label" | "runScript">,
  script: string,
  timeoutMs: number,
): Promise<string> {
  const result = await machine.runScript(script, timeoutMs);
  const outcome = scriptOutcome(result.code, result.stdout);
  if (outcome.ok) return outcome.value;
  throw new Error(outcome.reason ?? `${machine.label} did not finish this step. ${result.stderr.trim()}`.trim());
}

async function register(machine: SetupMachineLink, folder: string): Promise<void> {
  if (!folder.startsWith("/")) throw new Error(`${machine.label} did not say where the project is.`);
  if (machine.projection()?.projects.some((project) => project.path === folder)) return;
  const answer = await machine.command(
    RpcRequest.parse({
      protocolVersion: RUNTIME_PROTOCOL_VERSION,
      commandId: randomUUID(),
      command: { type: "project.register", path: folder },
    }),
  );
  if (!answer.accepted) throw new Error(answer.error?.message ?? "ZLI could not add the project.");
}

/** Takes secret values out of text that a command printed. Very short ones would blank out ordinary words. */
export function hide(text: string, values: readonly string[]): string {
  return (
    [...values]
      // A value of several lines, such as a private key, can be printed in part.
      .flatMap((value) => [
        value,
        encodeURIComponent(value),
        ...value.split(/\r?\n/u).filter((line) => line.length >= 12),
      ])
      .filter((value) => value.length >= 4)
      .sort((a, b) => b.length - a.length)
      .reduce((clean, value) => clean.replaceAll(value, "***"), text)
  );
}
