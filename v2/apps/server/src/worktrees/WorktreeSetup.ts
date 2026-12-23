import { randomUUID } from "node:crypto";

import {
  CommandId,
  ProjectId,
  type RuntimeCommand,
  type RuntimeEventEnvelope,
  type SetupDecision,
  TerminalId,
  WorktreeId,
  type WorktreeSetupProjection,
} from "@zli-v2/contracts";

import { folderInRepository } from "../git/folderInRepository.js";
import { GitProcess } from "../git/GitProcess.js";
import type { Engine } from "../orchestration/Engine.js";
import type { TerminalService } from "../terminal/TerminalService.js";
import { copyIntoWorktree } from "./WorktreeCopy.js";
import { readZliConfig } from "./zliConfig.js";

export type WorktreeSetupContext = {
  worktreeId: string;
  projectId: string;
  repoPath: string;
  worktreePath: string;
  signal: AbortSignal;
};

type TerminalOutcome = { kind: "exited"; code: number } | { kind: "failed"; message: string };

/**
 * Agents queued for the worktree wait while setup does, so an unanswered prompt cannot hold them
 * forever. Unanswered commands are skipped rather than run, because nobody approved them.
 */
export const SETUP_APPROVAL_TIMEOUT_MS = 10 * 60_000;

export type WorktreeSetupOptions = { approvalTimeoutMs?: number };

/**
 * The shell a setup command runs in. A login shell on Unix so PATH matches the person's terminal.
 * On Windows it is cmd.exe, as for npm scripts: Windows PowerShell 5.1 has no `&&` and its `>` writes UTF-16.
 */
export function setupShell(command: string, platform: NodeJS.Platform = process.platform) {
  return platform === "win32"
    ? { shell: "cmd.exe", args: ["/d", "/s", "/c", `"${command}"`] }
    : { shell: "/bin/bash", args: ["-lc", command] };
}

/**
 * Copies zli.json files into a new worktree and runs its setup commands, each in a visible terminal.
 * Runs while the worktree is "bootstrapping", and keeps queued agents paused if setup fails or is
 * interrupted until the person retries, resumes, or explicitly continues anyway.
 */
export class WorktreeSetupRunner {
  private readonly shutdown = new AbortController();
  private readonly decisions = new Map<string, (decision: SetupDecision) => void>();
  private readonly terminals = new Map<string, (outcome: TerminalOutcome) => void>();
  private readonly active = new Set<string>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly unsubscribe: () => void;
  private readonly unsubscribeExit: () => void;
  private readonly git = new GitProcess();

  constructor(
    private readonly engine: Engine,
    terminalService: Pick<TerminalService, "subscribeExit">,
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly options: WorktreeSetupOptions = {},
  ) {
    this.unsubscribe = engine.subscribe((envelope) => this.onEvent(envelope));
    this.unsubscribeExit = terminalService.subscribeExit((terminalId, event) => {
      this.terminals.get(terminalId)?.({ kind: "exited", code: event.code });
    });
  }

  stop(): void {
    this.shutdown.abort();
    this.unsubscribe();
    this.unsubscribeExit();
    for (const controller of this.controllers.values()) controller.abort();
    this.controllers.clear();
  }

  /**
   * Reconciles persisted setup records after ZLI restarts. Pending approvals stay waiting (refreshed
   * if zli.json changed so approval is never bypassed); in-flight copy or commands become interrupted
   * at their saved step without silently rerunning side effects.
   */
  async reconcile(stopDetached?: (terminalId: TerminalId) => Promise<void>): Promise<void> {
    const projection = await this.engine.projection();
    for (const setup of projection.worktreeSetups ?? []) {
      if (setup.status !== "copying" && setup.status !== "waiting" && setup.status !== "running") continue;
      const project = projection.projects.find((entry) => entry.projectId === setup.projectId);

      if (setup.status === "waiting") {
        await this.reconcileWaiting(setup, project?.path);
      } else if (setup.status === "copying") {
        await this.report({
          ...setup,
          status: "interrupted",
          copyDone: false,
          errorMessage: "ZLI closed while copying files from the main checkout.",
        });
      } else {
        const completedCommands = setup.completedCommands ?? setup.commandIndex ?? 0;
        const terminal = projection.terminals.find(
          (entry) => entry.terminalId === setup.terminalId && entry.worktreeId === setup.worktreeId,
        );
        if (terminal && (terminal.status === "running" || terminal.status === "starting")) {
          // The daemon can outlive the runtime. Normal terminal restoration would otherwise
          // reattach to this command or spawn it again before the person chooses Resume.
          await stopDetached?.(terminal.terminalId).catch(() => undefined);
          await this.dispatch({
            type: "terminal.status",
            terminalId: terminal.terminalId,
            status: "failed",
            errorMessage: "Setup was interrupted.",
          });
        }
        await this.report({
          ...setup,
          status: "interrupted",
          copyDone: true,
          completedCommands,
          errorMessage: interruptedCommandMessage(setup),
        });
      }
    }
  }

  async run(context: WorktreeSetupContext): Promise<void> {
    if (this.active.has(context.worktreeId)) return;
    this.active.add(context.worktreeId);
    const signal = AbortSignal.any([context.signal, this.shutdown.signal]);
    try {
      const config = await readZliConfig(context.repoPath);
      if (config.status === "missing") return;
      const base = {
        worktreeId: WorktreeId.parse(context.worktreeId),
        projectId: ProjectId.parse(context.projectId),
        commands: [] as string[],
        commandsHash: "",
        copied: [] as string[],
        skipped: [] as WorktreeSetupProjection["skipped"],
      };
      if (config.status === "invalid") {
        await this.report({ ...base, status: "invalid", errorMessage: config.message });
        return;
      }
      const commands = config.config.worktree?.setup ?? [];
      const patterns = config.config.worktree?.copy ?? [];
      if (commands.length === 0 && patterns.length === 0) return;
      let setup: WorktreeSetupProjection = {
        ...base,
        status: "copying",
        commands,
        commandsHash: config.commandsHash ?? "",
        copyDone: false,
        completedCommands: 0,
      };
      await this.report(setup);
      try {
        const copy = await copyIntoWorktree({
          repoPath: context.repoPath,
          worktreePath: context.worktreePath,
          folder: await folderInRepository(this.git, context.repoPath),
          patterns,
        });
        setup = { ...setup, copied: copy.copied, skipped: copy.skipped, copyDone: true };
      } catch (error) {
        await this.report({
          ...setup,
          status: "failed",
          copyDone: false,
          errorMessage: `Copying files failed: ${messageOf(error)}`,
        });
        return;
      }
      if (commands.length === 0) {
        await this.report(succeededSetup(setup));
        return;
      }
      if (!(await this.isApproved(setup))) {
        setup = { ...setup, status: "waiting" };
        const decision = await this.waitForDecision(setup, signal);
        if (decision === "timed-out") {
          const minutes = Math.max(1, Math.round(this.approvalTimeoutMs / 60_000));
          await this.report({
            ...stripRunFields(setup),
            status: "skipped",
            errorMessage: `Setup was skipped because nobody approved the commands within ${minutes} minute${minutes === 1 ? "" : "s"}.`,
          });
          return;
        }
        if (decision === "skip") {
          await this.report({ ...stripRunFields(setup), status: "skipped" });
          return;
        }
        setup = { ...setup, approvedHash: setup.commandsHash };
      }
      await this.runCommands({ ...context, signal }, setup, 0);
    } catch (error) {
      // Rejecting bootstrap rolls back the Git checkout. Shutdown must leave it for recovery.
      if (!this.shutdown.signal.aborted || context.signal.aborted || !isAbortError(error)) throw error;
    } finally {
      this.active.delete(context.worktreeId);
    }
  }

  private async reconcileWaiting(setup: WorktreeSetupProjection, repoPath: string | undefined): Promise<void> {
    if (!repoPath) return;
    const config = await readZliConfig(repoPath);
    if (config.status === "missing") {
      await this.report(succeededSetup({ ...setup, commands: [], commandsHash: "" }));
      return;
    }
    if (config.status === "invalid") {
      await this.report({ ...stripRunFields(setup), status: "invalid", errorMessage: config.message });
      return;
    }
    const commands = config.config.worktree?.setup ?? [];
    const commandsHash = config.commandsHash ?? "";
    if (commands.length === 0) {
      await this.report(succeededSetup({ ...setup, commands: [], commandsHash: "" }));
      return;
    }
    if (commandsHash !== setup.commandsHash) {
      const completedCommands = commonCompletedPrefix(setup.commands, commands, setup.completedCommands ?? 0);
      await this.report({
        ...stripRunFields(setup),
        status: "waiting",
        commands,
        commandsHash,
        completedCommands,
        approvedHash: undefined,
      });
    }
  }

  private async retry(worktreeId: string): Promise<void> {
    if (this.active.has(worktreeId)) return;
    const controller = new AbortController();
    this.active.add(worktreeId);
    this.controllers.set(worktreeId, controller);
    try {
      const projection = await this.engine.projection();
      const worktree = projection.worktrees.find((entry) => entry.worktreeId === worktreeId);
      const project = worktree
        ? projection.projects.find((entry) => entry.projectId === worktree.projectId)
        : undefined;
      const existing = projection.worktreeSetups?.find((entry) => entry.worktreeId === worktreeId);
      if (!worktree || !project || !existing) return;

      const context: WorktreeSetupContext = {
        worktreeId: worktree.worktreeId,
        projectId: project.projectId,
        repoPath: project.path,
        worktreePath: worktree.path,
        signal: controller.signal,
      };

      const config = await readZliConfig(project.path);
      if (config.status === "missing") {
        await this.report(succeededSetup({ ...existing, commands: [], commandsHash: "" }));
        return;
      }
      if (config.status === "invalid") {
        await this.report({ ...stripRunFields(existing), status: "invalid", errorMessage: config.message });
        return;
      }

      const commands = config.config.worktree?.setup ?? [];
      const patterns = config.config.worktree?.copy ?? [];
      const commandsHash = config.commandsHash ?? "";
      const completedCommands = commonCompletedPrefix(existing.commands, commands, existing.completedCommands ?? 0);
      const approvedHash = existing.approvedHash === commandsHash ? existing.approvedHash : undefined;

      let setup: WorktreeSetupProjection = {
        ...stripRunFields(existing),
        commands,
        commandsHash,
        completedCommands,
        approvedHash,
      };

      if (!existing.copyDone && patterns.length > 0) {
        setup = { ...setup, status: "copying", copyDone: false };
        await this.report(setup);
        try {
          const copy = await copyIntoWorktree({
            repoPath: context.repoPath,
            worktreePath: context.worktreePath,
            folder: await folderInRepository(this.git, context.repoPath),
            patterns,
          });
          setup = {
            ...setup,
            copied: uniqueStrings([...setup.copied, ...copy.copied]),
            skipped: copy.skipped,
            copyDone: true,
          };
        } catch (error) {
          await this.report({
            ...setup,
            status: "failed",
            copyDone: false,
            errorMessage: `Copying files failed: ${messageOf(error)}`,
          });
          return;
        }
      } else {
        setup = { ...setup, copyDone: true };
      }

      if (commands.length === 0 || completedCommands >= commands.length) {
        await this.report(succeededSetup(setup));
        return;
      }

      if (!(await this.isApproved(setup))) {
        await this.report({ ...setup, status: "waiting", approvedHash: undefined });
        return;
      }

      await this.runCommands(context, setup, completedCommands);
    } catch (error) {
      if (!isAbortError(error)) {
        const projection = await this.engine.projection();
        const current = projection.worktreeSetups?.find((entry) => entry.worktreeId === worktreeId);
        if (current) {
          await this.report({ ...current, status: "failed", errorMessage: messageOf(error) });
        }
      }
    } finally {
      this.active.delete(worktreeId);
      if (this.controllers.get(worktreeId) === controller) this.controllers.delete(worktreeId);
    }
  }

  private async handleRecoveredDecision(
    event: Extract<RuntimeEventEnvelope["event"], { type: "worktree.setup.responded" }>,
  ): Promise<void> {
    if (event.decision === "skip") return;
    if (this.active.has(event.worktreeId)) return;
    const controller = new AbortController();
    this.active.add(event.worktreeId);
    this.controllers.set(event.worktreeId, controller);
    try {
      const projection = await this.engine.projection();
      const worktree = projection.worktrees.find((entry) => entry.worktreeId === event.worktreeId);
      const project = worktree
        ? projection.projects.find((entry) => entry.projectId === worktree.projectId)
        : undefined;
      const existing = projection.worktreeSetups?.find((entry) => entry.worktreeId === event.worktreeId);
      if (!worktree || !project || !existing) return;

      const config = await readZliConfig(project.path);
      if (config.status === "missing") {
        await this.report(succeededSetup({ ...existing, commands: [], commandsHash: "" }));
        return;
      }
      if (config.status === "invalid") {
        await this.report({ ...stripRunFields(existing), status: "invalid", errorMessage: config.message });
        return;
      }

      const commands = config.config.worktree?.setup ?? [];
      const commandsHash = config.commandsHash ?? "";
      if (commands.length === 0) {
        await this.report(succeededSetup({ ...existing, commands: [], commandsHash: "" }));
        return;
      }

      const completedCommands = commonCompletedPrefix(existing.commands, commands, existing.completedCommands ?? 0);
      // Never bypass approval if zli.json changed on disk between showing the prompt and answering it.
      if (commandsHash !== event.commandsHash) {
        await this.report({
          ...stripRunFields(existing),
          status: "waiting",
          commands,
          commandsHash,
          completedCommands,
          approvedHash: undefined,
        });
        return;
      }

      if (completedCommands >= commands.length) {
        await this.report(succeededSetup({ ...existing, commands, commandsHash, completedCommands, copyDone: true }));
        return;
      }

      const context: WorktreeSetupContext = {
        worktreeId: worktree.worktreeId,
        projectId: project.projectId,
        repoPath: project.path,
        worktreePath: worktree.path,
        signal: controller.signal,
      };
      const setup: WorktreeSetupProjection = {
        ...stripRunFields(existing),
        commands,
        commandsHash,
        completedCommands,
        approvedHash: event.commandsHash,
        copyDone: true,
      };
      await this.runCommands(context, setup, completedCommands);
    } catch (error) {
      if (!isAbortError(error)) {
        const projection = await this.engine.projection();
        const current = projection.worktreeSetups?.find((entry) => entry.worktreeId === event.worktreeId);
        if (current) {
          await this.report({ ...current, status: "failed", errorMessage: messageOf(error) });
        }
      }
    } finally {
      this.active.delete(event.worktreeId);
      if (this.controllers.get(event.worktreeId) === controller) this.controllers.delete(event.worktreeId);
    }
  }

  private async runCommands(
    context: WorktreeSetupContext,
    initialSetup: WorktreeSetupProjection,
    startIndex: number,
  ): Promise<void> {
    let setup = initialSetup;
    for (let index = startIndex; index < setup.commands.length; index += 1) {
      const command = setup.commands[index];
      if (command === undefined) continue;
      const terminalId = TerminalId.parse(randomUUID());
      setup = {
        ...stripRunFields(setup),
        status: "running",
        commandIndex: index,
        completedCommands: index,
        terminalId,
      };
      await this.report(setup);
      const outcome = await this.runCommand(context, terminalId, command, index, setup.commands.length);
      if (outcome.kind === "failed") {
        await this.report({
          ...setup,
          status: "failed",
          completedCommands: index,
          errorMessage: outcome.message,
        });
        return;
      }
      if (outcome.code !== 0) {
        await this.report({
          ...setup,
          status: "failed",
          completedCommands: index,
          exitCode: outcome.code,
          errorMessage: `Setup command ${index + 1} of ${setup.commands.length} exited with code ${outcome.code}: ${command}`,
        });
        return;
      }
      setup = { ...setup, completedCommands: index + 1 };
    }
    await this.report(succeededSetup(setup));
  }

  private onEvent(envelope: RuntimeEventEnvelope): void {
    const event = envelope.event;
    if (event.type === "worktree.setup.responded") {
      const waiter = this.decisions.get(event.worktreeId);
      if (waiter) {
        waiter(event.decision);
      } else {
        void this.handleRecoveredDecision(event);
      }
    } else if (event.type === "worktree.setup.retry.requested") {
      void this.retry(event.worktreeId);
    } else if (event.type === "terminal.status.changed" && event.status === "failed") {
      this.terminals.get(event.terminalId)?.({
        kind: "failed",
        message: event.errorMessage ?? "The setup terminal could not start.",
      });
    } else if (
      event.type === "worktree.remove.requested" ||
      event.type === "worktree.removed" ||
      event.type === "worktree.archived" ||
      (event.type === "worktree.status.changed" && (event.status === "cancelling" || event.status === "cancelled"))
    ) {
      this.controllers.get(event.worktreeId)?.abort();
    }
  }

  private async isApproved(setup: WorktreeSetupProjection): Promise<boolean> {
    if (setup.approvedHash && setup.approvedHash === setup.commandsHash) return true;
    const projection = await this.engine.projection();
    return (projection.setupTrust ?? []).some(
      (trust) => trust.projectId === setup.projectId && trust.commandsHash === setup.commandsHash,
    );
  }

  private get approvalTimeoutMs(): number {
    return this.options.approvalTimeoutMs ?? SETUP_APPROVAL_TIMEOUT_MS;
  }

  private async waitForDecision(
    setup: WorktreeSetupProjection,
    signal: AbortSignal,
  ): Promise<SetupDecision | "timed-out"> {
    const decision = new Promise<SetupDecision | "timed-out">((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settle = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        this.decisions.delete(setup.worktreeId);
      };
      const onAbort = () => {
        settle();
        reject(abortError());
      };
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
      this.decisions.set(setup.worktreeId, (value) => {
        settle();
        resolve(value);
      });
      timer = setTimeout(() => {
        settle();
        resolve("timed-out");
      }, this.approvalTimeoutMs);
    });
    // The waiter is registered before the record is published, so an instant answer is not missed.
    await this.report(setup);
    return decision;
  }

  private async runCommand(
    context: WorktreeSetupContext,
    terminalId: TerminalId,
    command: string,
    index: number,
    total: number,
  ): Promise<TerminalOutcome> {
    const outcome = new Promise<TerminalOutcome>((resolve, reject) => {
      const finish = () => {
        this.terminals.delete(terminalId);
        context.signal.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        finish();
        void this.dispatch({ type: "terminal.stop", terminalId }).catch(() => undefined);
        reject(abortError());
      };
      if (context.signal.aborted) return onAbort();
      context.signal.addEventListener("abort", onAbort, { once: true });
      this.terminals.set(terminalId, (value) => {
        finish();
        resolve(value);
      });
    });
    const { shell, args } = setupShell(command, this.platform);
    const receipt = await this.dispatch({
      type: "terminal.create",
      terminalId,
      worktreeId: WorktreeId.parse(context.worktreeId),
      cwd: context.worktreePath,
      shell,
      args,
      title: total > 1 ? `Setup ${index + 1}/${total}` : "Setup",
      cols: 120,
      rows: 32,
    });
    if (receipt.status === "rejected") {
      this.terminals.get(terminalId)?.({ kind: "failed", message: receipt.error?.message ?? "Setup could not start." });
    }
    return outcome;
  }

  private report(setup: WorktreeSetupProjection): Promise<unknown> {
    return this.dispatch({ type: "worktree.setup", setup });
  }

  private dispatch(command: RuntimeCommand) {
    return this.engine.dispatchPromise({ protocolVersion: 1, commandId: CommandId.parse(randomUUID()), command });
  }
}

/**
 * Counts how many already-completed commands at the start of `previous` are still identical in `next`.
 * If an earlier command changed, retries start from that changed step instead of skipping it.
 */
function commonCompletedPrefix(previous: readonly string[], next: readonly string[], completed: number): number {
  const limit = Math.min(completed, previous.length, next.length);
  let count = 0;
  while (count < limit && previous[count] === next[count]) count += 1;
  return count;
}

function stripRunFields(setup: WorktreeSetupProjection): WorktreeSetupProjection {
  const {
    commandIndex: _index,
    terminalId: _terminal,
    exitCode: _code,
    errorMessage: _error,
    continued: _continued,
    ...rest
  } = setup;
  return rest;
}

function succeededSetup(setup: WorktreeSetupProjection): WorktreeSetupProjection {
  return {
    ...stripRunFields(setup),
    status: "succeeded",
    copyDone: true,
    completedCommands: setup.commands.length,
  };
}

function interruptedCommandMessage(setup: WorktreeSetupProjection): string {
  if (setup.commandIndex !== undefined && setup.commands[setup.commandIndex]) {
    return `ZLI closed while running setup command ${setup.commandIndex + 1} of ${setup.commands.length}: ${setup.commands[setup.commandIndex]}`;
  }
  return "ZLI closed before setup finished.";
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function abortError(): Error {
  const error = new Error("Worktree setup was cancelled.");
  error.name = "AbortError";
  return error;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}
