import type { SandboxAwakeState } from "@zli-v2/contracts";

import { CloudProviderError } from "../cloud/CloudProvider.js";

/** Below the shortest idle timer among the services, Daytona's 15 minutes, with room for a retry. */
const RENEW_MS = 5 * 60_000;
const RETRY_MS = 60_000;
/** Agents often start the next step moments after one ends. */
const RELEASE_AFTER_MS = 60_000;
const TRIES_BEFORE_WARNING = 3;

export type SandboxKeeperDeps = {
  /** Asks the service for more time. False when it offers no way to ask. */
  keepAwake(machineId: string): Promise<boolean>;
  letSleep(machineId: string): Promise<void>;
  changed(machineId: string): void;
  /** Called once per stretch of work when the service will not keep the machine awake. */
  warn(machineId: string, message: string): void;
};

type Held = {
  connected: boolean;
  working: boolean;
  /** The service holds time that `letSleep` gives back. */
  extended: boolean;
  /** This service has no way to ask, so it is not asked again. */
  unsupported: boolean;
  problem: string | undefined;
  failures: number;
  /** Raised by every new request, so an answer to an older one is ignored. */
  turn: number;
  timer: ReturnType<typeof setTimeout> | undefined;
};

/**
 * Keeps cloud machines awake while an agent works there, and lets them sleep afterwards. It asks only while ZLI is
 * connected: with this computer off, a machine keeps the time it was last given, at most an hour.
 */
export class SandboxKeeper {
  readonly #machines = new Map<string, Held>();

  constructor(private readonly deps: SandboxKeeperDeps) {}

  update(machineId: string, now: { connected: boolean; working: boolean }): void {
    const known = this.#machines.get(machineId);
    if (!known && !(now.connected && now.working)) return;
    const held = known ?? fresh();
    this.#machines.set(machineId, held);
    if (held.connected === now.connected && held.working === now.working) return;
    const kept = held.connected && held.working;
    const startedWork = now.working && !held.working;
    held.connected = now.connected;
    held.working = now.working;
    if (startedWork) held.failures = 0;
    if (now.connected && now.working) {
      if (!kept) this.#extend(machineId, held);
    } else {
      this.#stop(held);
      if (now.connected && held.extended) {
        this.#releaseSoon(machineId, held);
      } else if (!now.working && held.problem) {
        held.problem = undefined;
      }
    }
    this.deps.changed(machineId);
  }

  state(machineId: string): SandboxAwakeState | undefined {
    const held = this.#machines.get(machineId);
    if (!held || held.unsupported) return undefined;
    return {
      held: held.connected && held.working && held.extended && !held.problem,
      ...(held.problem ? { problem: held.problem.slice(0, 500) } : {}),
    };
  }

  forget(machineId: string): void {
    const held = this.#machines.get(machineId);
    if (held) this.#stop(held);
    this.#machines.delete(machineId);
  }

  dispose(): void {
    for (const machineId of [...this.#machines.keys()]) this.forget(machineId);
  }

  #stop(held: Held): void {
    held.turn += 1;
    clearTimeout(held.timer);
    held.timer = undefined;
  }

  #extend(machineId: string, held: Held): void {
    this.#stop(held);
    if (held.unsupported) return;
    const turn = held.turn;
    void this.deps.keepAwake(machineId).then(
      (asked) => {
        if (asked) held.extended = true;
        if (turn !== held.turn) {
          // The work ended before the service answered, so nothing has planned to give this time back.
          const idle = held.connected && !held.working && this.#machines.get(machineId) === held;
          if (asked && idle && !held.timer) this.#releaseSoon(machineId, held);
          return;
        }
        held.failures = 0;
        held.unsupported = !asked;
        held.problem = undefined;
        if (asked) held.timer = later(() => this.#extend(machineId, held), RENEW_MS);
        this.deps.changed(machineId);
      },
      (error: unknown) => {
        if (turn !== held.turn) return;
        held.failures += 1;
        held.timer = later(() => this.#extend(machineId, held), RETRY_MS);
        if (held.failures < TRIES_BEFORE_WARNING && isPassing(error)) return;
        const message = error instanceof Error ? error.message : String(error);
        const first = held.problem === undefined;
        held.problem = message;
        if (first) this.deps.warn(machineId, message);
        this.deps.changed(machineId);
      },
    );
  }

  #releaseSoon(machineId: string, held: Held): void {
    held.timer = later(() => void this.#release(machineId, held), RELEASE_AFTER_MS);
  }

  async #release(machineId: string, held: Held): Promise<void> {
    held.timer = undefined;
    held.extended = false;
    held.problem = undefined;
    // A machine that cannot be told to sleep sooner still sleeps when the time it was given runs out.
    await this.deps.letSleep(machineId).catch(() => undefined);
    // Work that began while the service was still being told must be asked for again.
    if (held.connected && held.working) this.#extend(machineId, held);
    this.deps.changed(machineId);
  }
}

/** Whether the next try may work without anyone changing anything. */
function isPassing(error: unknown): boolean {
  if (!(error instanceof CloudProviderError)) return true;
  return error.retryable || error.status === undefined || error.status >= 500 || error.status === 429;
}

function later(run: () => void, ms: number): ReturnType<typeof setTimeout> {
  const timer = setTimeout(run, ms);
  timer.unref?.();
  return timer;
}

function fresh(): Held {
  return {
    connected: false,
    working: false,
    extended: false,
    unsupported: false,
    problem: undefined,
    failures: 0,
    turn: 0,
    timer: undefined,
  };
}
