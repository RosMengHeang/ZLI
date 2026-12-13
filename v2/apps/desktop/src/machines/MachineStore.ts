import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import {
  DEFAULT_REMOTE_LAUNCHER,
  directHostAlias,
  formatSshAddress,
  parseSshAddress,
  RemoteMachineConfig,
  type RemoteMachineInput,
  remoteMachineId,
} from "@zli-v2/contracts";
import { z } from "zod";

const StoreFile = z.object({ version: z.literal(1), machines: z.array(RemoteMachineConfig) });

/** This release supports one remote machine beside this computer. */
export const MAX_REMOTE_MACHINES = 1;

/** The saved remote machines. Names and commands only; keys, passwords, and tokens are never written here. */
export class MachineStore {
  #machines: RemoteMachineConfig[];

  constructor(private readonly path: string) {
    this.#machines = readMachines(path);
  }

  list(): readonly RemoteMachineConfig[] {
    return this.#machines;
  }

  async add(input: RemoteMachineInput): Promise<RemoteMachineConfig> {
    const direct = parseSshAddress(input.host);
    const host = direct ? directHostAlias(direct) : input.host;
    const machineId = remoteMachineId(host);
    if (this.#machines.some((machine) => machine.machineId === machineId)) {
      throw new Error(`${input.host} is already added.`);
    }
    if (this.#machines.length >= MAX_REMOTE_MACHINES) {
      throw new Error("ZLI supports one remote machine for now. Remove the other one first.");
    }
    const machine = RemoteMachineConfig.parse({
      machineId,
      host,
      label: input.label?.trim() || (direct ? formatSshAddress(direct) : host).slice(0, 60),
      launcher: input.launcher ?? DEFAULT_REMOTE_LAUNCHER,
      ...(direct ? { direct } : {}),
    });
    await this.#save([...this.#machines, machine]);
    return machine;
  }

  async remove(machineId: string): Promise<void> {
    await this.#save(this.#machines.filter((machine) => machine.machineId !== machineId));
  }

  async #save(machines: RemoteMachineConfig[]): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const temporary = `${this.path}.tmp`;
    await writeFile(temporary, JSON.stringify({ version: 1, machines }, null, 2), { encoding: "utf8", mode: 0o600 });
    await rename(temporary, this.path);
    this.#machines = machines;
  }
}

function readMachines(path: string): RemoteMachineConfig[] {
  try {
    const parsed = StoreFile.safeParse(JSON.parse(readFileSync(path, "utf8")));
    return parsed.success ? parsed.data.machines.slice(0, MAX_REMOTE_MACHINES) : [];
  } catch {
    return [];
  }
}
