import { describe, expect, it } from "vitest";

import { TerminalHistory } from "./TerminalHistory.js";

const KB = 1024;

/** A screen redraw: about 1 KB with no line break, as an agent's spinner prints. */
function redraw(sequence: number): Buffer {
  return Buffer.from(`\u001b[24A${`frame ${sequence} working `.padEnd(KB, ".")}`);
}

function fill(history: TerminalHistory, count: number): void {
  for (let sequence = 1; sequence <= count; sequence += 1) history.push(sequence, redraw(sequence));
}

describe("TerminalHistory", () => {
  it("gives back every chunk within its limits while holding a fraction of their size", () => {
    const history = new TerminalHistory({ maxChunks: 5_000, maxBytes: 8 * KB * KB, maxLines: 5_000 });
    fill(history, 4_000);

    const all = [...history.after(0)];
    expect(all.map((entry) => entry.sequence)).toEqual(Array.from({ length: 4_000 }, (_, index) => index + 1));
    expect(all.every((entry) => entry.bytes.equals(redraw(entry.sequence)))).toBe(true);
    expect([...history.after(3_990)].map((entry) => entry.sequence)).toEqual([
      3_991, 3_992, 3_993, 3_994, 3_995, 3_996, 3_997, 3_998, 3_999, 4_000,
    ]);
    expect([...history.newestFirst()].map((entry) => entry.sequence)).toEqual(
      all.map((entry) => entry.sequence).reverse(),
    );
    expect(history.heldBytes).toBeLessThan(KB * KB);
  });

  it("never drops output still within the limits, and holds at most one block past them", () => {
    const history = new TerminalHistory({ maxChunks: 5_000, maxBytes: 2 * KB * KB, maxLines: 5_000 });
    fill(history, 6_000);

    const bytes = [...history.after(0)].reduce((sum, entry) => sum + entry.bytes.length, 0);
    expect(bytes).toBeGreaterThanOrEqual(2 * KB * KB);
    expect(bytes).toBeLessThanOrEqual(2 * KB * KB + 256 * KB);
    expect(history.oldestSequence).toBe([...history.after(0)][0]?.sequence);
    expect(history.chunkCount).toBe([...history.after(0)].length);
  });

  it("keeps the newest chunk, and older ones the limit still reaches, however many lines a chunk has", () => {
    const history = new TerminalHistory({ maxChunks: 5_000, maxBytes: 8 * KB * KB, maxLines: 5_000 });
    // `yes ""` prints line breaks alone, and one batch of terminal output holds 16 KB of them.
    history.push(1, Buffer.alloc(16 * KB, "\n"));
    expect(history.chunkCount).toBe(1);
    history.push(2, Buffer.from("$ "));
    expect([...history.after(0)].map((entry) => entry.sequence)).toEqual([1, 2]);
  });

  it("keeps everything readable after a terminal exits", () => {
    const history = new TerminalHistory({ maxChunks: 5_000, maxBytes: 8 * KB * KB, maxLines: 5_000 });
    fill(history, 300);
    const before = history.heldBytes;
    history.packAll();
    expect([...history.after(0)]).toHaveLength(300);
    expect(history.heldBytes).toBeLessThan(before / 4);
  });
});
