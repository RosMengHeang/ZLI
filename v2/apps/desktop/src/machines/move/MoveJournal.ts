import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { MachineId, MoveId, MoveStart } from "@zli-v2/contracts";
import * as z from "zod";

/** A move that has not reached its end on both machines yet. */
export const JournalEntry = MoveStart.extend({
  moveId: MoveId,
  toLabel: z.string().min(1),
  /**
   * `moving`: nothing has been handed over, so it can be undone. `handing-over`: the source may have let the chat
   * go, so only the machines can say who has it. `undoing`: the machines in `undo` still have to clean up.
   */
  phase: z.enum(["moving", "handing-over", "undoing"]),
  undo: z.array(MachineId).default([]),
});
export type JournalEntry = z.infer<typeof JournalEntry>;

const JournalFile = z.object({
  version: z.literal(1),
  moves: z.array(JournalEntry),
  /** Machines the person agreed to send chats to. */
  agreed: z.array(MachineId),
});
type JournalFile = z.infer<typeof JournalFile>;

/** What a move still owes after ZLI closes halfway. Holds no chat text and no file contents. */
export class MoveJournal {
  #file: JournalFile;
  #tail: Promise<void> = Promise.resolve();

  constructor(private readonly path: string) {
    this.#file = read(path);
  }

  list(): readonly JournalEntry[] {
    return this.#file.moves;
  }

  agreed(machineId: string): boolean {
    return this.#file.agreed.some((entry) => entry === machineId);
  }

  agree(machineId: MachineId): Promise<void> {
    return this.#change((file) => ({ ...file, agreed: [...new Set([...file.agreed, machineId])] }));
  }

  /** Called when a machine is removed, so a new one under its name is asked about again. */
  forget(machineId: string): Promise<void> {
    return this.#change((file) => ({
      ...file,
      agreed: file.agreed.filter((entry) => entry !== machineId),
      moves: file.moves.filter((entry) => entry.from !== machineId && entry.to !== machineId),
    }));
  }

  put(entry: JournalEntry): Promise<void> {
    return this.#change((file) => ({
      ...file,
      moves: [...file.moves.filter((other) => other.moveId !== entry.moveId), entry],
    }));
  }

  drop(moveId: string): Promise<void> {
    return this.#change((file) => ({ ...file, moves: file.moves.filter((entry) => entry.moveId !== moveId) }));
  }

  #change(next: (file: JournalFile) => JournalFile): Promise<void> {
    const write = this.#tail.then(async () => {
      const file = next(this.#file);
      await mkdir(dirname(this.path), { recursive: true });
      const temporary = `${this.path}.tmp`;
      await writeFile(temporary, JSON.stringify(file), { encoding: "utf8", mode: 0o600, flush: true });
      await rename(temporary, this.path);
      this.#file = file;
    });
    this.#tail = write.catch(() => undefined);
    return write;
  }
}

function read(path: string): JournalFile {
  try {
    const parsed = JournalFile.safeParse(JSON.parse(readFileSync(path, "utf8")));
    if (parsed.success) return parsed.data;
  } catch {
    // The first move has not happened yet.
  }
  return { version: 1, moves: [], agreed: [] };
}
