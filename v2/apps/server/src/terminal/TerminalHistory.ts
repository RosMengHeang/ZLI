import { deflateRawSync, inflateRawSync } from "node:zlib";

export type HistoryLimits = { maxChunks: number; maxBytes: number; maxLines: number };
type HistoryEntry = { sequence: number; bytes: Buffer };
type RecentEntry = HistoryEntry & { lines: number };
/** Consecutive chunks compressed together. `lengths` cuts them apart again. */
type PackedBlock = { firstSequence: number; lengths: Uint32Array; bytes: number; lines: number; data: Buffer };

const PACK_BYTES = 256 * 1024;
/** Newest output kept as it came, so an attach that only missed a little unpacks nothing. */
const UNPACKED_BYTES = 2 * PACK_BYTES;

/**
 * A terminal's scrollback, in chunks numbered one after another. An agent that redraws its screen all day fills
 * the whole limit, once in the daemon and once in the app's server, so output past the newest part is compressed.
 */
export class TerminalHistory {
  private readonly packed: PackedBlock[] = [];
  private readonly recent: RecentEntry[] = [];
  private recentBytes = 0;
  private chunks = 0;
  private bytes = 0;
  private lines = 0;

  constructor(private readonly limits: HistoryLimits) {}

  get chunkCount(): number {
    return this.chunks;
  }

  /** The oldest chunk still held, or undefined when there is none. */
  get oldestSequence(): number | undefined {
    return this.packed[0]?.firstSequence ?? this.recent[0]?.sequence;
  }

  /** Bytes this history takes in memory. */
  get heldBytes(): number {
    return this.packed.reduce((sum, block) => sum + block.data.length, this.recentBytes);
  }

  push(sequence: number, bytes: Buffer): void {
    const lines = countLines(bytes);
    this.recent.push({ sequence, bytes, lines });
    this.recentBytes += bytes.length;
    this.chunks += 1;
    this.bytes += bytes.length;
    this.lines += lines;
    this.trim();
    while (this.recentBytes > UNPACKED_BYTES && this.recent.length > 1) this.pack(PACK_BYTES);
  }

  /** Compresses everything, for a terminal that has exited and will rarely be read again. */
  packAll(): void {
    while (this.recent.length > 0) this.pack(PACK_BYTES);
  }

  /** Chunks after `sequence`, oldest first. */
  *after(sequence: number): Generator<HistoryEntry> {
    for (const block of this.packed) {
      if (block.firstSequence + block.lengths.length - 1 <= sequence) continue;
      for (const entry of unpack(block)) if (entry.sequence > sequence) yield entry;
    }
    for (const entry of this.recent) if (entry.sequence > sequence) yield entry;
  }

  /** Every chunk, newest first. */
  *newestFirst(): Generator<HistoryEntry> {
    for (let index = this.recent.length - 1; index >= 0; index -= 1) {
      const entry = this.recent[index];
      if (entry) yield entry;
    }
    for (let index = this.packed.length - 1; index >= 0; index -= 1) {
      const block = this.packed[index];
      if (block) yield* unpack(block).reverse();
    }
  }

  private trim(): void {
    while (this.overLimit(0, 0, 0)) {
      const block = this.packed[0];
      if (block) {
        // A block goes only once nothing in it is within the limits any more.
        if (!this.overLimit(block.lengths.length, block.bytes, block.lines, true)) return;
        this.packed.shift();
        this.forget(block.lengths.length, block.bytes, block.lines);
        continue;
      }
      const entry = this.recent.shift();
      if (!entry) return;
      this.recentBytes -= entry.bytes.length;
      this.forget(1, entry.bytes.length, entry.lines);
    }
  }

  /** Whether the history without these is over a limit, or with `full`, still reaches one. */
  private overLimit(chunks: number, bytes: number, lines: number, full = false): boolean {
    const slack = full ? 0 : 1;
    return (
      this.chunks - chunks >= this.limits.maxChunks + slack ||
      this.bytes - bytes >= this.limits.maxBytes + slack ||
      this.lines - lines >= this.limits.maxLines + slack
    );
  }

  private forget(chunks: number, bytes: number, lines: number): void {
    this.chunks -= chunks;
    this.bytes -= bytes;
    this.lines -= lines;
  }

  private pack(maxBytes: number): void {
    let count = 0;
    let bytes = 0;
    let lines = 0;
    for (const entry of this.recent) {
      if (count > 0 && bytes + entry.bytes.length > maxBytes) break;
      count += 1;
      bytes += entry.bytes.length;
      lines += entry.lines;
    }
    const entries = this.recent.splice(0, count);
    const first = entries[0];
    if (!first) return;
    this.recentBytes -= bytes;
    this.packed.push({
      firstSequence: first.sequence,
      lengths: Uint32Array.from(entries, (entry) => entry.bytes.length),
      bytes,
      lines,
      data: deflateRawSync(Buffer.concat(entries.map((entry) => entry.bytes)), { level: 3 }),
    });
  }
}

function unpack(block: PackedBlock): HistoryEntry[] {
  const all = inflateRawSync(block.data);
  let offset = 0;
  return Array.from(block.lengths, (length, index) => {
    const bytes = all.subarray(offset, offset + length);
    offset += length;
    return { sequence: block.firstSequence + index, bytes };
  });
}

function countLines(bytes: Buffer): number {
  if (bytes.length === 0) return 0;
  let lines = 0;
  for (let at = bytes.indexOf(10); at >= 0; at = bytes.indexOf(10, at + 1)) lines += 1;
  return lines || 1;
}
