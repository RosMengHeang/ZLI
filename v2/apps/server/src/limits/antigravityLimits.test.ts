import { FIVE_HOUR_WINDOW, WEEKLY_WINDOW } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import {
  AGY_PRINT_USAGE_ARGS,
  AGY_USAGE_ARGS,
  type AgyRun,
  antigravityLimitRead,
  readAntigravityLimits,
} from "./antigravityLimits.js";

/** The shape `agy usage --json` prints: one group per model family, one bucket per limit. */
const usage = {
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-5h",
              name: "5-Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.42,
              reset_time: "2026-12-08T17:00:00Z",
            },
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.9891999959945679,
              reset_time: "2026-12-14T05:43:25Z",
            },
            { id: "gemini-argon-wtu-weekly", remaining_fraction: 0.95, reset_time: "2026-12-14T05:43:25Z" },
          ],
        },
        {
          name: "Third-Party Models",
          buckets: [
            { id: "3p-5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
            { id: "3p-weekly", disabled: true },
          ],
        },
      ],
    },
  },
};

function runner(replies: Record<string, AgyRun | undefined>) {
  const calls: string[] = [];
  return {
    calls,
    run: async (args: readonly string[]) => {
      const key = args.join(" ");
      calls.push(key);
      return replies[key];
    },
  };
}

describe("antigravityLimitRead", () => {
  it("reads one window per model group and length, fullest first", () => {
    expect(antigravityLimitRead(usage)).toEqual({
      state: "ok",
      windows: [
        { scope: "Gemini", durationMinutes: FIVE_HOUR_WINDOW, usedPercent: 58, resetsAt: "2026-12-08T17:00:00.000Z" },
        { scope: "Gemini", durationMinutes: WEEKLY_WINDOW, usedPercent: 5, resetsAt: "2026-12-14T05:43:25.000Z" },
        { scope: "Third-Party", durationMinutes: FIVE_HOUR_WINDOW, usedPercent: 0 },
      ],
    });
  });

  it("says there are no limits when agy lists no buckets", () => {
    expect(antigravityLimitRead({ command: { data: { groups: [] } } })).toMatchObject({ state: "unavailable" });
  });
});

describe("readAntigravityLimits", () => {
  it("asks agy usage for JSON", async () => {
    const { run, calls } = runner({
      [AGY_USAGE_ARGS.join(" ")]: { code: 0, stdout: JSON.stringify(usage), stderr: "" },
    });
    expect(await readAntigravityLimits(run)).toMatchObject({ state: "ok" });
    expect(calls).toEqual(["usage --json"]);
  });

  it("falls back to print mode on an agy older than 1.5.22", async () => {
    const { run, calls } = runner({
      [AGY_USAGE_ARGS.join(" ")]: { code: 1, stdout: "", stderr: "error: unknown command 'usage'" },
      [AGY_PRINT_USAGE_ARGS.join(" ")]: {
        code: 0,
        stdout: `Checking quota...\n${JSON.stringify(usage)}\n`,
        stderr: "",
      },
    });
    expect(await readAntigravityLimits(run)).toMatchObject({ state: "ok" });
    expect(calls).toEqual(["usage --json", AGY_PRINT_USAGE_ARGS.join(" ")]);
  });

  it("reports an API key login as having no plan limits", async () => {
    const { run } = runner({
      [AGY_USAGE_ARGS.join(" ")]: {
        code: 1,
        stdout: "",
        stderr: "agy usage is not available when signed in with a Gemini API key",
      },
      [AGY_PRINT_USAGE_ARGS.join(" ")]: { code: 1, stdout: "", stderr: "" },
    });
    expect(await readAntigravityLimits(run)).toMatchObject({ state: "unavailable" });
  });

  it("reports a signed-out agy", async () => {
    const { run } = runner({
      [AGY_USAGE_ARGS.join(" ")]: { code: 1, stdout: "", stderr: "You are not signed in. Run agy to sign in." },
      [AGY_PRINT_USAGE_ARGS.join(" ")]: { code: 1, stdout: "", stderr: "You are not signed in." },
    });
    expect(await readAntigravityLimits(run)).toMatchObject({ state: "signed-out" });
  });

  it("reports an error when agy times out", async () => {
    const { run } = runner({});
    expect(await readAntigravityLimits(run)).toMatchObject({ state: "error" });
  });
});
