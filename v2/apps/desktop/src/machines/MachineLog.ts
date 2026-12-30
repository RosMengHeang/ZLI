import { appendFile, rename, stat } from "node:fs/promises";

import type { MachineView } from "@zli-v2/contracts";

import { redactCloudSecrets } from "./cloud/redact.js";

const MAX_BYTES = 512 * 1024;

/**
 * What happened to each remote machine, kept on disk so a failure can still be read after its message is gone.
 * Secrets are taken out before a line is written. One older file is kept.
 */
export class MachineLog {
  readonly #seen = new Map<string, string>();
  #writing: Promise<void> = Promise.resolve();

  constructor(
    private readonly path: string,
    private readonly maxBytes = MAX_BYTES,
  ) {}

  write(subject: string, text: string): Promise<void> {
    const words = redactCloudSecrets(text)
      .replace(/[^\s@]+@(?=[A-Za-z0-9])/gu, "")
      .replace(/\s+/gu, " ")
      .slice(0, 1_000);
    const line = `${new Date().toISOString()} ${subject}: ${words}\n`;
    this.#writing = this.#writing.then(() => this.#append(line)).catch(() => undefined);
    return this.#writing;
  }

  /** Writes a line for every machine whose state changed since the last view. */
  view(view: MachineView): void {
    for (const machine of view.machines) {
      if (machine.kind === "local") continue;
      const { link, runtime, step, problem, cloud } = machine;
      const state = [
        link,
        step,
        `zli ${runtime}`,
        cloud && `${cloud.provider} ${cloud.state}`,
        problem && `${problem.code}: ${problem.message}`,
      ]
        .filter(Boolean)
        .join(", ");
      if (this.#seen.get(machine.machineId) === state) continue;
      this.#seen.set(machine.machineId, state);
      void this.write(machine.machineId, state);
    }
  }

  async #append(line: string): Promise<void> {
    const size = await stat(this.path).then(
      (found) => found.size,
      () => 0,
    );
    if (size > this.maxBytes) await rename(this.path, `${this.path}.old`);
    await appendFile(this.path, line, { encoding: "utf8", mode: 0o600 });
  }
}
