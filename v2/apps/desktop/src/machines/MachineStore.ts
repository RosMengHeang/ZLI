import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import {
  type CloudMachineMeta,
  DEFAULT_REMOTE_LAUNCHER,
  directHostAlias,
  formatSshAddress,
  MAX_REMOTE_MACHINES,
  parseSshAddress,
  RemoteMachineConfig,
  type RemoteMachineInput,
  remoteMachineId,
} from "@zli-v2/contracts";
import * as z from "zod";

const StoreFile = z.object({ version: z.literal(1), machines: z.array(z.unknown()) });

/** The saved remote machines. Names and commands only; keys, passwords, and tokens are never written here. */
export class MachineStore {
  #machines: RemoteMachineConfig[];
  /** Entries this version cannot read, such as a newer service. They are written back as they were. */
  readonly #unread: readonly unknown[];
  #saving: Promise<unknown> = Promise.resolve();

  constructor(private readonly path: string) {
    const { machines, unread } = readMachines(path);
    this.#machines = machines;
    this.#unread = unread;
  }

  list(): readonly RemoteMachineConfig[] {
    return this.#machines;
  }

  /** Runs changes one after another, so each starts from the list the last one saved. */
  #inTurn<T>(change: () => Promise<T>): Promise<T> {
    const next = this.#saving.then(change);
    this.#saving = next.catch(() => undefined);
    return next;
  }

  add(input: RemoteMachineInput & { cloud?: CloudMachineMeta }): Promise<RemoteMachineConfig> {
    return this.#inTurn(() => this.#add(input));
  }

  async #add(input: RemoteMachineInput & { cloud?: CloudMachineMeta }): Promise<RemoteMachineConfig> {
    const direct = parseSshAddress(input.host);
    const host = direct ? directHostAlias(direct) : input.host;
    const machineId = remoteMachineId(host);
    if (this.#machines.some((machine) => machine.machineId === machineId)) {
      throw new Error(`${input.host} is already added.`);
    }
    if (this.#machines.length >= MAX_REMOTE_MACHINES) {
      throw new Error(`ZLI supports up to ${MAX_REMOTE_MACHINES} remote machines. Remove one first.`);
    }
    const machine = RemoteMachineConfig.parse({
      machineId,
      host,
      label: input.label?.trim() || (direct ? formatSshAddress(direct) : host).slice(0, 60),
      launcher: input.launcher ?? DEFAULT_REMOTE_LAUNCHER,
      ...(direct ? { direct } : {}),
      ...(input.cloud ? { cloud: input.cloud } : {}),
    });
    await this.#save([...this.#machines, machine]);
    return machine;
  }

  upsert(machine: RemoteMachineConfig): Promise<RemoteMachineConfig> {
    return this.#inTurn(() => this.#upsert(machine));
  }

  async #upsert(machine: RemoteMachineConfig): Promise<RemoteMachineConfig> {
    const parsed = RemoteMachineConfig.parse(machine);
    const exists = this.#machines.some((entry) => entry.machineId === parsed.machineId);
    if (!exists && this.#machines.length >= MAX_REMOTE_MACHINES) {
      throw new Error(`ZLI supports up to ${MAX_REMOTE_MACHINES} remote machines. Remove one first.`);
    }
    const next = exists
      ? this.#machines.map((entry) => (entry.machineId === parsed.machineId ? parsed : entry))
      : [...this.#machines, parsed];
    await this.#save(next);
    return parsed;
  }

  remove(machineId: string): Promise<void> {
    return this.#inTurn(() => this.#save(this.#machines.filter((machine) => machine.machineId !== machineId)));
  }

  async #save(machines: RemoteMachineConfig[]): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const temporary = `${this.path}.tmp`;
    const file = { version: 1, machines: [...machines, ...this.#unread] };
    await writeFile(temporary, JSON.stringify(file, null, 2), { encoding: "utf8", mode: 0o600 });
    await rename(temporary, this.path);
    this.#machines = machines;
  }
}

function readMachines(path: string): { machines: RemoteMachineConfig[]; unread: unknown[] } {
  const machines: RemoteMachineConfig[] = [];
  const unread: unknown[] = [];
  try {
    for (const entry of StoreFile.parse(JSON.parse(readFileSync(path, "utf8"))).machines) {
      const parsed = RemoteMachineConfig.safeParse(entry);
      if (parsed.success && machines.length < MAX_REMOTE_MACHINES) machines.push(parsed.data);
      else unread.push(entry);
    }
  } catch {
    return { machines: [], unread: [] };
  }
  return { machines, unread };
}
