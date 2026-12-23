import type { RuntimeProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { checkTerminal, readCheckOutput } from "./runChecks.js";

describe("readCheckOutput", () => {
  it("leaves the marker out of the output, and says when there is none", () => {
    expect(readCheckOutput("a\r\nb\r\nZLI_CHECK_FAILED\r\n")).toEqual({ kind: "failed", output: "a\nb" });
    expect(readCheckOutput("half way")).toEqual({ kind: "stopped", output: "half way" });
  });
});

describe("checkTerminal", () => {
  const projection = (recordedAt: string) =>
    ({
      terminals: [
        { terminalId: "old", worktreeId: "w", title: "Check, run 1", createdAt: "2026-01-01T00:00:00.000Z" },
        { terminalId: "new", worktreeId: "w", title: "Check, run 1", createdAt: "2026-01-01T00:10:00.000Z" },
        { terminalId: "shell", worktreeId: "w", title: "Shell" },
      ],
      checkpoints: [{ worktreeId: "w", recordedAt }],
    }) as unknown as RuntimeProjection;

  it("uses the newest check, and none once the run's files changed after it", () => {
    expect(checkTerminal(projection("2026-01-01T00:05:00.000Z"), "w")?.terminalId).toBe("new");
    expect(checkTerminal(projection("2026-01-01T00:15:00.000Z"), "w")).toBeUndefined();
  });
});
