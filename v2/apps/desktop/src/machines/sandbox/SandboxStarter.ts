import { randomBytes, randomUUID } from "node:crypto";

import { agentFit } from "@zli-v2/client-runtime";
import {
  CLOUD_PROVIDER_PLANS,
  COPY_PROVIDERS,
  type CloudProviderId,
  type FolderProgress,
  type FolderSend,
  installCommand,
  ListedProviderKind,
  LOCAL_MACHINE_ID,
  type MachineId,
  type MoveArrival,
  MoveId,
  type ProviderDiscovery,
  ProviderDiscoveryList,
  RpcRequest,
  RUNTIME_PROTOCOL_VERSION,
  type RuntimeCommand,
  SANDBOX_AGENT_SIGN_INS,
  SANDBOX_BASE_WEBSITES,
  type SandboxAgent,
  type SandboxStart,
  type SandboxStartInput,
  type SandboxStartStep,
  sandboxAbilities,
  sandboxAgentOf,
  ThreadId,
  type WorktreeId,
} from "@zli-v2/contracts";
import * as z from "zod";

import type { FetchLike } from "../cloud/CloudProvider.js";
import { hashCommands } from "./detectSetup.js";
import { checkGitHubAccess } from "./github.js";
import type { SandboxConnectionStore } from "./SandboxConnectionStore.js";
import type { ProjectSpec, SandboxPlanner } from "./SandboxPlanner.js";
import { hide, runStep, type SandboxSetups, type SetupMachineLink } from "./SandboxSetups.js";
import {
  agentScript,
  agentSignInScript,
  commandsScript,
  forgetMachineScript,
  gitHubScript,
  packagesScript,
  secretsScript,
} from "./setupScripts.js";

const MINUTE = 60_000;
/** The variable each agent reads its key from. Codex has none and gets a file. */
const KEY_ENV: Record<Exclude<SandboxAgent, "codex">, string> = {
  "claude-code": "ANTHROPIC_API_KEY",
  "cursor-agent": "CURSOR_API_KEY",
  droid: "FACTORY_API_KEY",
  gemini: "GEMINI_API_KEY",
  copilot: "COPILOT_GITHUB_TOKEN",
};

/** The machines a start makes and wakes. */
export type StarterCloud = {
  /** Asks the person, in a system dialog, to agree to machines being made with this service. */
  confirm(provider: CloudProviderId, savesCopy: boolean): Promise<boolean>;
  create(input: { provider: CloudProviderId; name: string; copyId?: string }): Promise<StarterMachine>;
  /** Wakes and connects a machine this start already made. */
  reopen(machineId: MachineId): Promise<StarterMachine>;
  saveCopy(machineId: MachineId, name: string): Promise<string | undefined>;
  copyIsGone(error: unknown): boolean;
};
export type StarterMachine = { machineId: MachineId; problem?: string };

export type SandboxStarterDeps = {
  cloud: StarterCloud;
  connections: SandboxConnectionStore;
  planner: Pick<SandboxPlanner, "spec" | "folder" | "worked">;
  setups: Pick<SandboxSetups, "record">;
  machine(machineId: MachineId): SetupMachineLink | undefined;
  sendFolder(input: FolderSend): Promise<{ worktreeId: WorktreeId } | undefined>;
  cancelFolder(moveId: string): void;
  setWebsites(machineId: MachineId, domains: readonly string[] | undefined): Promise<void>;
  busy(machineId: MachineId, busy: boolean): void;
  fetch: FetchLike;
  changed(starts: SandboxStart[]): void;
  log?(subject: string, text: string): void;
  pollMs?: number;
};

type Run = {
  input: SandboxStartInput;
  progress: SandboxStart;
  cancelled: boolean;
  /** Steps that ended well, which trying again does not repeat. */
  done: Set<SandboxStartStep>;
  /** The send on its way, so cancelling can stop it. */
  sending?: MoveId;
  worktreeId?: WorktreeId;
  skipSetup: boolean;
  /** The person asked to try again, so a failed zli.json setup is run once more instead of reported. */
  again: boolean;
  /** GitHub access was put on the machine. */
  github: boolean;
  hidden: string[];
};

class Cancelled extends Error {}
/** The machine and the files are there, and only the person can do what is left. */
class NeedsPerson extends Error {}

const STEPS: readonly SandboxStartStep[] = ["create", "tools", "sign-in", "send", "setup", "chat"];
const MAX_KEPT = 20;

/**
 * Starts a chat on a machine that does not exist yet: makes it, puts the agent and its sign-in there, sends the
 * project, runs its setup, and sends the message. It runs here and not in a window, so it goes on while the person
 * works elsewhere. Every step keeps what it made, so trying again carries on where it stopped.
 */
export class SandboxStarter {
  readonly #runs = new Map<string, Run>();
  /** The last create on each service. A service makes one machine at a time. */
  readonly #creating = new Map<CloudProviderId, Promise<unknown>>();

  constructor(private readonly deps: SandboxStarterDeps) {}

  list(): SandboxStart[] {
    return [...this.#runs.values()].map((run) => run.progress);
  }

  /** Returns once the person agreed to the service, and works on from there. */
  async start(input: SandboxStartInput): Promise<SandboxStart> {
    const known = this.#runs.get(input.startId);
    if (known) return known.progress;
    // Throws here, while the message is still in the box, when the folder is gone.
    this.deps.planner.folder(input.worktreeId);
    const { connections, cloud } = this.deps;
    if (!connections.hasAgreed(input.provider)) {
      const savesCopy = COPY_PROVIDERS.includes(input.provider) && connections.shown().keepCopies;
      if (!(await cloud.confirm(input.provider, savesCopy))) throw new Error("Starting the sandbox was cancelled.");
      await connections.agree(input.provider);
    }
    const run: Run = {
      input,
      cancelled: false,
      done: new Set(),
      skipSetup: false,
      again: false,
      github: false,
      hidden: [],
      progress: {
        startId: input.startId,
        title: titleOf(input.text),
        provider: input.provider,
        agent: input.agent.provider,
        step: "create",
        state: "running",
      },
    };
    this.#runs.set(input.startId, run);
    this.#forgetOld();
    void this.#go(run);
    return run.progress;
  }

  retry(startId: string, options: { skipSetup?: boolean } = {}): void {
    const run = this.#runs.get(startId);
    if (!run || run.progress.state === "running" || run.progress.state === "done") return;
    run.cancelled = false;
    run.skipSetup = options.skipSetup === true;
    run.again = true;
    // At once, so the window does not offer the same button twice.
    this.#set(run, { state: "running", message: undefined, canSkip: undefined });
    void this.#go(run);
  }

  cancel(startId: string): void {
    const run = this.#runs.get(startId);
    if (run?.progress.state !== "running") return;
    run.cancelled = true;
    if (run.sending) this.deps.cancelFolder(run.sending);
    this.#set(run, { message: "Stopping after this step." });
  }

  dismiss(startId: string): void {
    const run = this.#runs.get(startId);
    if (!run || run.progress.state === "running") return;
    this.#runs.delete(startId);
    this.deps.changed(this.list());
  }

  /** The message as it was typed, for a person who gives up on the sandbox. */
  text(startId: string): string | undefined {
    return this.#runs.get(startId)?.input.text;
  }

  /**
   * What the machine's page shows first: the chat, or a new one in the project's folder. The message goes along only
   * once nothing here can send it any more, so it is never sent twice.
   */
  arrival(startId: string): MoveArrival | undefined {
    const run = this.#runs.get(startId);
    const { machineId, threadId } = run?.progress ?? {};
    if (!run || !machineId) return undefined;
    if (threadId) return { machineId, show: { threadId } };
    if (!run.worktreeId) return { machineId, show: { settings: "machines" } };
    const { accountId: _here, ...agent } = run.input.agent;
    const text = handsOver(run.progress) ? run.input.text : "";
    return { machineId, show: { draft: { worktreeId: run.worktreeId, text, agent } } };
  }

  /** Called when the machine was opened. A message that went along is the person's to send now. */
  opened(startId: string): void {
    const progress = this.#runs.get(startId)?.progress;
    if (progress && (progress.state === "done" || handsOver(progress))) this.dismiss(startId);
  }

  /** How far the project's files have come, from the coordinator that sends them. */
  folderProgress({ moveId, step, sentBytes, totalBytes }: FolderProgress): void {
    const run = [...this.#runs.values()].find((entry) => entry.sending === moveId);
    if (!run || run.cancelled) return;
    this.#set(run, step === "sending" && totalBytes ? { sentBytes: sentBytes ?? 0, totalBytes } : {});
  }

  /** A machine that was removed cannot be carried on with. */
  forget(machineId: string): void {
    for (const run of this.#runs.values()) {
      if (run.progress.machineId !== machineId) continue;
      if (run.progress.state === "running") run.cancelled = true;
      else this.dismiss(run.progress.startId);
    }
  }

  async #go(run: Run): Promise<void> {
    const machineBefore = run.progress.machineId;
    if (machineBefore) this.deps.busy(machineBefore, true);
    try {
      const spec = await this.deps.planner.spec(run.input.worktreeId);
      run.hidden = [spec.githubToken, ...Object.values(spec.secrets)].filter((value): value is string => !!value);
      for (const step of STEPS) {
        if (run.cancelled) throw new Cancelled();
        if (run.done.has(step)) {
          if (step === "create") await this.#reopen(run);
          continue;
        }
        const { message: _message, canSkip: _canSkip, sentBytes: _sent, totalBytes: _total, ...rest } = run.progress;
        run.progress = { ...rest, step, state: "running" };
        this.deps.changed(this.list());
        await this.#step(run, step, spec);
        run.done.add(step);
      }
      await this.#finish(run, spec);
    } catch (error) {
      const message = hide(error instanceof Error ? error.message : String(error), run.hidden).slice(0, 4_000);
      if (run.cancelled) this.#set(run, { state: "cancelled", message: cancelledText(run.progress) });
      else if (error instanceof NeedsPerson) this.#set(run, { state: "needs-you", message });
      else {
        this.deps.log?.("start sandbox chat", message);
        this.#set(run, { state: "failed", message, ...(run.progress.step === "setup" ? { canSkip: true } : {}) });
      }
    } finally {
      const { machineId } = run.progress;
      if (machineId) this.deps.busy(machineId, false);
    }
  }

  #step(run: Run, step: SandboxStartStep, spec: ProjectSpec): Promise<void> {
    switch (step) {
      case "create":
        return this.#create(run);
      case "tools":
        return this.#tools(run);
      case "sign-in":
        return this.#signIn(run, spec);
      case "send":
        return this.#send(run);
      case "setup":
        return this.#setup(run, spec);
      case "chat":
        return this.#chat(run);
    }
  }

  async #create(run: Run): Promise<void> {
    const { provider, worktreeId, agent } = run.input;
    const before = run.progress.machineId;
    if (before) return this.#reopen(run);
    const turn = (this.#creating.get(provider) ?? Promise.resolve()).then(async () => {
      if (run.cancelled) throw new Cancelled();
      const name = machineName(this.deps.planner.folder(worktreeId).name);
      const copy = this.deps.connections.copyFor(provider, sandboxAgentOf(agent.provider));
      if (!copy) return this.deps.cloud.create({ provider, name });
      try {
        return await this.deps.cloud.create({ provider, name, copyId: copy.copyId });
      } catch (error) {
        if (!this.deps.cloud.copyIsGone(error)) throw error;
        // Deleted at the service, or of a version it no longer runs.
        await this.deps.connections.removeCopy(copy);
        return this.deps.cloud.create({ provider, name });
      }
    });
    const settled = turn.catch(() => undefined);
    this.#creating.set(provider, settled);
    const made = await turn;
    this.deps.busy(made.machineId, true);
    this.#set(run, { machineId: made.machineId });
    if (made.problem) throw new Error(made.problem);
  }

  async #reopen(run: Run): Promise<void> {
    const { machineId } = run.progress;
    if (!machineId) throw new Error("The sandbox was not made.");
    if (this.deps.machine(machineId)) return;
    const { problem } = await this.deps.cloud.reopen(machineId);
    if (problem) throw new Error(problem);
  }

  async #tools(run: Run): Promise<void> {
    const machine = this.#machine(run);
    const { provider } = run.input.agent;
    const installed = async () => {
      const found = (await discover(machine)).find((entry) => entry.provider === provider);
      return found?.status === "found";
    };
    if (!(await installed())) {
      const listed = ListedProviderKind.safeParse(provider).data;
      const command = listed && installCommand(listed, "posix");
      if (!command)
        throw new NeedsPerson("ZLI has no install command for this agent. Open the sandbox and install it there.");
      this.#set(run, { message: "Installing the agent." });
      await runStep(machine, agentScript(command), 15 * MINUTE);
      if (!(await installed()))
        throw new Error(`The agent was installed on ${machine.label}, but ZLI cannot find it there.`);
      await this.#saveCopy(run, machine);
    }
  }

  /** Saves the machine while it has only tools on it: no sign-in, secret, or project yet. */
  async #saveCopy(run: Run, machine: SetupMachineLink): Promise<void> {
    const { connections, cloud } = this.deps;
    const { provider } = run.input;
    const { machineId } = run.progress;
    const agent = sandboxAgentOf(run.input.agent.provider);
    if (!machineId || !agent || run.cancelled || !COPY_PROVIDERS.includes(provider)) return;
    if (!connections.shown().keepCopies || connections.copyFor(provider, agent)) return;
    this.#set(run, { message: "Saving a copy, so the next sandbox starts without installing." });
    let failed: unknown;
    await machine.restart(async () => {
      try {
        await runStep(machine, forgetMachineScript(), 2 * MINUTE);
        const copyId = await cloud.saveCopy(machineId, machineName(`zli-${agent}`));
        if (copyId) await connections.addCopy({ provider, copyId, agent, createdAt: new Date().toISOString() });
      } catch (error) {
        failed = error;
      }
    });
    // The next sandbox installs again, and this one goes on.
    if (failed) this.deps.log?.("save sandbox copy", failed instanceof Error ? failed.message : String(failed));
  }

  async #signIn(run: Run, spec: ProjectSpec): Promise<void> {
    const machine = this.#machine(run);
    const { connections, fetch } = this.deps;
    const agent = sandboxAgentOf(run.input.agent.provider);
    const secret = agent && (await connections.signIn(agent));
    let changed = false;
    if (agent && secret) {
      run.hidden.push(secret);
      const script =
        agent === "codex" ? { env: {}, codexKey: secret } : { env: { [variableFor(agent, secret)]: secret } };
      changed = (await runStep(machine, agentSignInScript(script), MINUTE)) === "changed";
    }
    const token = spec.githubToken ?? (spec.repo ? await connections.gitHubToken() : undefined);
    if (token && spec.repo) {
      run.hidden.push(token);
      try {
        const access = await checkGitHubAccess(fetch, token, spec.repo);
        // Noted first, so a sign-in left by a run that was cut off is still known and can be removed.
        await this.#record(run, spec, { github: true });
        await runStep(machine, gitHubScript({ token, ...access }), 5 * MINUTE);
      } catch (error) {
        const reason = hide(error instanceof Error ? error.message : String(error), run.hidden);
        this.#set(run, { note: `The agent cannot push to GitHub from there. ${reason}`.slice(0, 1_000) });
      }
    }
    if (Object.keys(spec.secrets).length > 0)
      changed = (await runStep(machine, secretsScript(spec.key, spec.secrets), MINUTE)) === "changed" || changed;
    if (changed) await machine.restart();
  }

  async #send(run: Run): Promise<void> {
    const { machineId } = run.progress;
    if (!machineId) throw new Error("The sandbox was not made.");
    const { worktreeId, agent } = run.input;
    run.sending = MoveId.parse(randomUUID());
    try {
      const sent = await this.deps.sendFolder({
        moveId: run.sending,
        worktreeId,
        from: LOCAL_MACHINE_ID,
        to: machineId,
        provider: agent.provider,
      });
      if (!sent) throw new Cancelled();
      run.worktreeId = sent.worktreeId;
    } finally {
      delete run.sending;
    }
  }

  async #setup(run: Run, spec: ProjectSpec): Promise<void> {
    const machine = this.#machine(run);
    const { machineId } = run.progress;
    if (!run.worktreeId || !machineId) throw new Error("The project is not on the sandbox yet.");
    const folder = await this.#ownSetup(run, machine, run.worktreeId);
    if (run.skipSetup) return;
    if (spec.packages.length > 0) {
      this.#set(run, { message: "Installing packages." });
      await runStep(machine, packagesScript(spec.packages), 20 * MINUTE);
    }
    if (spec.commands.length > 0) {
      this.#set(run, { message: `Running ${spec.commands.at(-1)}`.slice(0, 200) });
      await runStep(machine, commandsScript(spec.key, folder, spec.commands), 45 * MINUTE);
    }
    if (spec.websites && sandboxAbilities(run.input.provider).websites)
      await this.deps.setWebsites(machineId, [...new Set([...SANDBOX_BASE_WEBSITES, ...spec.websites])]);
    else if (spec.websites)
      throw new Error(
        `${CLOUD_PROVIDER_PLANS[run.input.provider].displayName} cannot limit websites, and this project's setup asks for that.`,
      );
  }

  /** Waits for the setup in the project's zli.json, which ZLI on the machine runs in every new folder. */
  async #ownSetup(run: Run, machine: SetupMachineLink, worktreeId: WorktreeId): Promise<string> {
    let asked = false;
    for (;;) {
      if (run.cancelled) throw new Cancelled();
      const projection = machine.projection();
      const worktree = projection?.worktrees.find((entry) => entry.worktreeId === worktreeId);
      const setup = projection?.worktreeSetups?.find((entry) => entry.worktreeId === worktreeId);
      if (worktree?.status === "ready") return worktree.path;
      if (worktree?.status === "failed" || worktree?.status === "cancelled")
        throw new Error(worktree.errorMessage ?? "The project's folder could not be made ready.");
      if (setup?.status === "waiting" && !asked) {
        asked = true;
        if (!this.deps.connections.knowsCommands(hashCommands(setup.commands)))
          throw new NeedsPerson(
            "The project's zli.json has setup commands you have not seen. Open the sandbox to check them, then press Try again.",
          );
        await send(machine, {
          type: "worktree.setup.respond",
          worktreeId,
          commandsHash: setup.commandsHash,
          decision: "run-once",
        });
      }
      if (setup?.status === "running")
        this.#set(run, { message: `Running ${setup.commands[setup.commandIndex ?? 0]}` });
      if ((setup?.status === "failed" || setup?.status === "interrupted") && !setup.continued) {
        if (run.skipSetup) await send(machine, { type: "worktree.setup.continue", worktreeId });
        else if (run.again) await send(machine, { type: "worktree.setup.retry", worktreeId });
        else throw new Error(setup.errorMessage ?? "A command in the project's zli.json failed.");
        run.again = false;
      }
      await new Promise((resolve) => setTimeout(resolve, this.deps.pollMs ?? 400));
    }
  }

  async #chat(run: Run): Promise<void> {
    const machine = this.#machine(run);
    const { worktreeId, progress } = run;
    const { agent, text, fast } = run.input;
    const worktree = machine.projection()?.worktrees.find((entry) => entry.worktreeId === worktreeId);
    if (!worktreeId || !worktree) throw new Error("The project's folder is not on the sandbox any more.");
    const { provider, model, reasoningEffort, permissionMode } = agent;
    const fit = agentFit({ provider, model, reasoningEffort }, await discover(machine));
    if (fit.kind === "missing") throw new Error(`The agent is not on ${machine.label} any more.`);
    if (fit.kind === "signed-out") {
      const known = sandboxAgentOf(provider);
      const name = known ? SANDBOX_AGENT_SIGN_INS[known].name : "The agent";
      throw new NeedsPerson(`${name} is not signed in there. Open the sandbox, sign in, then press Send.`);
    }
    if (fit.kind === "no-plan") throw new NeedsPerson(fit.message);
    if (fit.kind === "model-missing")
      throw new NeedsPerson(`${fit.model} is not offered there. Open the sandbox, pick a model, then press Send.`);
    // The window asked before it started this, so the sandbox does not ask the same about the same project.
    await send(machine, { type: "project.agents", projectId: worktree.projectId, trusted: true });
    // The same ids when it is tried again, so a lost answer does not start two agents.
    const threadId = ThreadId.parse(progress.startId);
    if (!machine.projection()?.threads.some((thread) => thread.threadId === threadId))
      await send(machine, {
        type: "thread.start",
        threadId,
        worktreeId,
        provider,
        cwd: worktree.path,
        permissionMode,
        ...(model ? { model } : {}),
      });
    await send(machine, {
      type: "thread.queue",
      threadId,
      queueId: progress.startId,
      text,
      ...(model ? { model } : {}),
      ...(reasoningEffort && !fit.effortDropped ? { reasoningEffort } : {}),
      ...(fast ? { fast } : {}),
    });
    this.#set(run, { threadId });
  }

  async #finish(run: Run, spec: ProjectSpec): Promise<void> {
    if (!run.skipSetup) {
      await this.#record(run, spec, { outcome: "done" });
      if (!spec.repo) this.deps.planner.worked(run.input.worktreeId);
    }
    this.#set(run, { state: "done", message: undefined });
  }

  async #record(run: Run, spec: ProjectSpec, given: { github?: true; outcome?: "done" }): Promise<void> {
    const { machineId } = run.progress;
    if (!machineId || !spec.repo) return;
    if (given.github) run.github = true;
    await this.deps.setups.record(machineId, {
      repo: spec.repo,
      ...(run.github ? { github: true } : {}),
      ...(given.outcome ? { outcome: given.outcome, ...(spec.websites ? { websites: spec.websites } : {}) } : {}),
    });
  }

  #machine(run: Run): SetupMachineLink {
    const machine = run.progress.machineId && this.deps.machine(run.progress.machineId);
    if (!machine) throw new Error("The connection to the sandbox was lost.");
    return machine;
  }

  #set(run: Run, patch: { [K in keyof SandboxStart]?: SandboxStart[K] | undefined }): void {
    const next = { ...run.progress, ...patch };
    for (const key of ["message", "canSkip"] as const) if (next[key] === undefined) delete next[key];
    run.progress = next as SandboxStart;
    this.deps.changed(this.list());
  }

  #forgetOld(): void {
    for (const [id, run] of this.#runs) {
      if (this.#runs.size <= MAX_KEPT) return;
      if (run.progress.state !== "running") this.#runs.delete(id);
    }
  }
}

async function send(machine: SetupMachineLink, command: RuntimeCommand): Promise<unknown> {
  const request = RpcRequest.parse({ protocolVersion: RUNTIME_PROTOCOL_VERSION, commandId: randomUUID(), command });
  const answer = await machine.command(request);
  if (!answer.accepted) throw new Error(answer.error?.message ?? `${machine.label} refused this step.`);
  return answer.result;
}

const Discovered = z.object({ providers: ProviderDiscoveryList });
async function discover(machine: SetupMachineLink): Promise<ProviderDiscovery[]> {
  return Discovered.parse(await send(machine, { type: "providers.discover" })).providers;
}

/** Claude Code takes a plan's token and an API key in two different variables. */
function variableFor(agent: Exclude<SandboxAgent, "codex">, secret: string): string {
  return agent === "claude-code" && secret.startsWith("sk-ant-oat") ? "CLAUDE_CODE_OAUTH_TOKEN" : KEY_ENV[agent];
}

/** A name every service accepts, with an end that tells two sandboxes of one project apart. */
function machineName(wanted: string): string {
  const slug = wanted
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^[^a-z]+|-+$/gu, "")
    .slice(0, 40)
    .replace(/-+$/u, "");
  return `${slug || "sandbox"}-${randomBytes(2).toString("hex")}`;
}

function titleOf(text: string): string {
  const line = text.trim().split(/\r?\n/u)[0]?.trim() ?? "";
  return line.length > 80 ? `${line.slice(0, 79).trimEnd()}…` : line || "New chat";
}

const handsOver = ({ state, step }: SandboxStart) => state === "needs-you" && step === "chat";

function cancelledText({ machineId }: SandboxStart): string {
  return machineId
    ? "Stopped. The sandbox was made and is in your list of machines. Delete it there if you do not need it."
    : "Stopped before a sandbox was made.";
}
