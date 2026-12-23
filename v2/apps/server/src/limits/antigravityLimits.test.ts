import { FIVE_HOUR_WINDOW, WEEKLY_WINDOW } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import {
  AGY_PRINT_USAGE_ARGS,
  AGY_USAGE_ARGS,
  type AgyRun,
  antigravityLimitRead,
  readAntigravityLimits,
  readGoogleLogin,
} from "./antigravityLimits.js";
import type { LimitRead } from "./PlanLimits.js";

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

  it("reports an error when agy cannot start", async () => {
    const { run } = runner({});
    expect(await readAntigravityLimits(run)).toMatchObject({ state: "error" });
  });

  it("backs off after a hung agy without starting print mode too", async () => {
    const { run, calls } = runner({
      [AGY_USAGE_ARGS.join(" ")]: { code: null, stdout: "", stderr: "", timedOut: true },
    });
    const read = await readAntigravityLimits(run);
    expect(read).toMatchObject({ state: "error" });
    expect(read.retryAfterMs).toBeGreaterThan(0);
    expect(calls).toEqual(["usage --json"]);
  });
});

describe("readGoogleLogin", () => {
  const ok: LimitRead = { state: "ok", windows: [{ scope: "Gemini", usedPercent: 10 }] };
  const signedOut: LimitRead = { state: "signed-out", message: "Not signed in to Antigravity CLI.", windows: [] };

  it("uses agy when it reports quota, without asking Gemini CLI", async () => {
    let askedGeminiCli = false;
    const read = await readGoogleLogin(
      async () => ok,
      async () => {
        askedGeminiCli = true;
        return ok;
      },
    );
    expect(read).toBe(ok);
    expect(askedGeminiCli).toBe(false);
  });

  it("falls back to a working Gemini CLI login when agy is signed out", async () => {
    expect(
      await readGoogleLogin(
        async () => signedOut,
        async () => ok,
      ),
    ).toBe(ok);
  });

  it("keeps agy's answer when Gemini CLI has no login either", async () => {
    const geminiSignedOut: LimitRead = { state: "signed-out", windows: [] };
    expect(
      await readGoogleLogin(
        async () => signedOut,
        async () => geminiSignedOut,
      ),
    ).toBe(signedOut);
  });

  it("keeps a 429 Google asked for over agy's local timeout backoff", async () => {
    const hung: LimitRead = {
      state: "error",
      message: "Antigravity did not report the quota. ZLI will try again.",
      windows: [],
      retryAfterMs: 2 * 60_000,
      retryAfterKind: "timeout",
    };
    const limited: LimitRead = {
      state: "error",
      message: "Google is limiting quota checks. ZLI will try again later.",
      windows: [],
      retryAfterMs: 30 * 60_000,
    };
    expect(
      await readGoogleLogin(
        async () => hung,
        async () => limited,
      ),
    ).toBe(limited);
    // Without a backoff Google asked for, agy's own answer stands.
    expect(
      await readGoogleLogin(
        async () => hung,
        async () => ({ state: "error", message: "Offline.", windows: [] }),
      ),
    ).toBe(hung);
  });

  it("does not mask transient Gemini CLI errors or expired logins behind a signed-out agy", async () => {
    const transient: LimitRead = { state: "error", message: "Offline.", windows: [] };
    const expired: LimitRead = { state: "expired", message: "Sign in again.", windows: [] };
    expect(
      await readGoogleLogin(
        async () => signedOut,
        async () => transient,
      ),
    ).toBe(transient);
    expect(
      await readGoogleLogin(
        async () => signedOut,
        async () => expired,
      ),
    ).toBe(expired);
  });
});
