import { describe, expect, it } from "vitest";

import { EventCompaction } from "./EventCompaction.js";

describe("EventCompaction", () => {
  it("continues where the last batch ended, past stretches with nothing to compress, and logs the total once", async () => {
    const batches = [
      { rewritten: 50, savedBytes: 100, next: 700 },
      { rewritten: 0, savedBytes: 0, next: 5_700 },
      { rewritten: 3, savedBytes: 20, next: undefined },
    ];
    const from: number[] = [];
    const logged: unknown[] = [];
    const compaction = new EventCompaction(
      {
        compressStoredEvents: async (_limit, _keep, after = 0) => {
          from.push(after);
          return batches[from.length - 1] ?? { rewritten: 0, savedBytes: 0, next: undefined };
        },
      },
      (message, detail) => logged.push([message, detail]),
    );
    expect(await compaction.runBatch()).toBe(true);
    expect(await compaction.runBatch()).toBe(true);
    expect(await compaction.runBatch()).toBe(false);
    expect(from).toEqual([0, 700, 5_700]);
    expect(logged).toEqual([["stored events compressed", { savedBytes: 120 }]]);
  });
});
