import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { CLAUDE_BACKOFF_MS, type ClaudeLimitDeps, claudeLimitRead, readClaudeLimits } from "./claudeLimits.js";
import { codexLimitRead, readCodexLimits, spendCodexReset } from "./codexLimits.js";
import {
  LIMITS_ERROR_RETRY_MS,
  LIMITS_FRESH_MS,
  LIMITS_MIN_REFRESH_MS,
  type LimitRead,
  type LimitTarget,
  PlanLimits,
  type ResetUser,
} from "./PlanLimits.js";
import { followTurns } from "./turnLimits.js";

/** Waits until the cache file holds exactly these logins. It is written half a second after a read, or later on a busy machine. */
async function savedLogins(cachePath: string, providers: string[]): Promise<void> {
  await vi.waitFor(
    async () => {
      const saved = JSON.parse(await readFile(cachePath, "utf8")) as Array<{ provider: string }>;
      expect(saved.map((entry) => entry.provider).sort()).toEqual(providers);
    },
    { timeout: 4_000 },
  );
}

describe("codexLimitRead", () => {
  it("reads the current camelCase answer, sorted by window length", () => {
    const read = codexLimitRead({
      rateLimits: {
        planType: "plus",
        primary: { usedPercent: 12, windowDurationMins: 10_080, resetsAt: 1_768_000_000 },
        secondary: { usedPercent: 34, windowDurationMins: 300, resetsAt: 1_767_000_000 },
      },
    });
    expect(read).toEqual({
      state: "ok",
      plan: "plus",
      windows: [
        { usedPercent: 34, durationMinutes: 300, resetsAt: new Date(1_767_000_000_000).toISOString() },
        { usedPercent: 12, durationMinutes: 10_080, resetsAt: new Date(1_768_000_000_000).toISOString() },
      ],
    });
  });

  it("prefers the codex limit when several are listed", () => {
    const read = codexLimitRead({
      rateLimits: { primary: { usedPercent: 99 } },
      rateLimitsByLimitId: { codex: { primary: { usedPercent: 7, windowDurationMins: 300 } } },
    });
    expect(read.windows).toEqual([{ usedPercent: 7, durationMinutes: 300 }]);
  });

  it("reads the older snake_case answer", () => {
    const read = codexLimitRead({
      rate_limits: { primary: { used_percent: 140, window_minutes: 300, resets_at: 1_767_000_000 } },
    });
    expect(read.windows).toEqual([
      { usedPercent: 100, durationMinutes: 300, resetsAt: new Date(1_767_000_000_000).toISOString() },
    ]);
  });

  it("says when a login has no plan limits", () => {
    expect(codexLimitRead({ rateLimits: { primary: null, secondary: null } }).state).toBe("unavailable");
    expect(codexLimitRead({ rateLimits: null }).state).toBe("unavailable");
  });

  it("labels a weekly-only plan by its length, not its slot", () => {
    const read = codexLimitRead({
      rateLimits: { primary: { usedPercent: 31, windowDurationMins: 10_080 }, secondary: null },
    });
    expect(read.windows).toEqual([{ usedPercent: 31, durationMinutes: 10_080 }]);
  });

  it("falls back to the slot only when a window has no length", () => {
    expect(
      codexLimitRead({ rateLimits: { primary: { usedPercent: 1 }, secondary: { usedPercent: 2 } } }).windows,
    ).toEqual([
      { usedPercent: 1, durationMinutes: 300 },
      { usedPercent: 2, durationMinutes: 10_080 },
    ]);
    expect(codexLimitRead({ rateLimits: { planType: "free", primary: { usedPercent: 1 } } }).windows).toEqual([
      { usedPercent: 1, durationMinutes: 43_200 },
    ]);
  });
});

describe("Codex free resets", () => {
  const rateLimits = { primary: { usedPercent: 90, windowDurationMins: 300 } };
  const resets = (rateLimitResetCredits: unknown) => codexLimitRead({ rateLimits, rateLimitResetCredits }).freeResets;

  it("counts them and gives the soonest expiry of those still available", () => {
    const credit = (status: string, expiresAt: number | null) => ({ id: "c", status, expiresAt, grantedAt: 1 });
    expect(
      resets({
        availableCount: 3,
        credits: [
          credit("available", 1_800_000_000),
          credit("available", 1_790_000_000),
          credit("redeemed", 1_700_000_000),
          credit("available", null),
        ],
      }),
    ).toEqual({ available: 3, expiresAt: new Date(1_790_000_000_000).toISOString() });
    expect(resets({ availableCount: 2, credits: null })).toEqual({ available: 2 });
    expect(resets({ availableCount: 0, credits: [] })).toEqual({ available: 0 });
  });

  it("keeps an unknown count unknown, as from an older Codex", () => {
    expect(resets(undefined)).toBeUndefined();
    expect(resets(null)).toBeUndefined();
  });

  it("says what Codex did, and throws when Codex did not say", async () => {
    let closed = 0;
    const spend = (outcome: unknown) =>
      spendCodexReset(
        async () => ({
          consumeRateLimitReset: async () => ({ outcome }),
          close: async () => {
            closed += 1;
          },
        }),
        "key",
      );
    expect(await spend("reset")).toBe("reset");
    expect(await spend("alreadyRedeemed")).toBe("reset");
    expect(await spend("nothingToReset")).toBe("nothing-to-reset");
    expect(await spend("noCredit")).toBe("none-left");
    await expect(spend("later")).rejects.toThrow();
    expect(closed).toBe(5);
  });
});

describe("readCodexLimits", () => {
  it("closes the app server after reading", async () => {
    let closed = false;
    const read = await readCodexLimits(async () => ({
      readRateLimits: async () => ({ rateLimits: { primary: { usedPercent: 5, windowDurationMins: 300 } } }),
      close: async () => {
        closed = true;
      },
    }));
    expect(read.state).toBe("ok");
    expect(closed).toBe(true);
  });

  it("turns a login error into signed out", async () => {
    const read = await readCodexLimits(async () => ({
      readRateLimits: async () => {
        throw new Error("Not logged in");
      },
      close: async () => undefined,
    }));
    expect(read.state).toBe("signed-out");
  });

  it("turns any other failure into an error without details", async () => {
    const read = await readCodexLimits(async () => {
      throw new Error("socket hang up");
    });
    expect(read).toMatchObject({ state: "error", windows: [] });
  });
});

describe("claudeLimitRead", () => {
  it("reads the 5-hour and weekly windows", () => {
    expect(
      claudeLimitRead({
        five_hour: { utilization: 86, resets_at: "2026-01-10T12:47:00+00:00" },
        seven_day: { utilization: 41.5, resets_at: null },
        seven_day_opus: null,
      }),
    ).toEqual({
      state: "ok",
      windows: [
        { durationMinutes: 300, usedPercent: 86, resetsAt: "2026-01-10T12:47:00.000Z" },
        { durationMinutes: 10_080, usedPercent: 41.5 },
      ],
    });
  });

  it("says when there are no windows", () => {
    expect(claudeLimitRead({}).state).toBe("unavailable");
    expect(claudeLimitRead({ five_hour: null, seven_day: null, extra_usage: { is_enabled: false } }).state).toBe(
      "unavailable",
    );
  });

  it("leaves out a 5-hour window that has not started, and keeps an unknown reset unknown", () => {
    expect(claudeLimitRead({ five_hour: null, seven_day: { utilization: 13, resets_at: null } }).windows).toEqual([
      { durationMinutes: 10_080, usedPercent: 13 },
    ]);
  });

  it("reads model limits from limits[] first, then the older flat keys", () => {
    const read = claudeLimitRead({
      five_hour: { used_percentage: 9, resets_at: 1_767_000_000 },
      seven_day: { utilization: 68, resets_at: 1_767_000_000_000 },
      seven_day_opus: { utilization: 50 },
      seven_day_sonnet: null,
      limits: [
        { kind: "session", percent: 9 },
        {
          kind: "weekly_scoped",
          percent: 100,
          resets_at: "2026-09-19T09:00:00Z",
          scope: { model: { display_name: "Fable" } },
        },
        { kind: "weekly_scoped", percent: 70, scope: { model: { display_name: "Opus" } } },
        { kind: "weekly_scoped", percent: 1, scope: { model: { id: null } } },
      ],
    });
    expect(read.windows).toEqual([
      { durationMinutes: 300, usedPercent: 9, resetsAt: new Date(1_767_000_000_000).toISOString() },
      { durationMinutes: 10_080, usedPercent: 68, resetsAt: new Date(1_767_000_000_000).toISOString() },
      { scope: "Fable", durationMinutes: 10_080, usedPercent: 100, resetsAt: "2026-09-19T09:00:00.000Z" },
      { scope: "Opus", durationMinutes: 10_080, usedPercent: 70 },
    ]);
  });

  it("reads the monthly extra-usage cap from spend, then extra_usage", () => {
    const money = (amount_minor: number) => ({ amount_minor, currency: "USD", exponent: 2 });
    expect(claudeLimitRead({ spend: { enabled: true, used: money(2_500), limit: money(10_000) } }).windows).toEqual([
      { kind: "spend", durationMinutes: 43_200, usedPercent: 25 },
    ]);
    expect(claudeLimitRead({ extra_usage: { is_enabled: true, monthly_limit: 50, used_credits: 40 } }).windows).toEqual(
      [{ kind: "spend", durationMinutes: 43_200, usedPercent: 80 }],
    );
  });
});

describe("readClaudeLimits", () => {
  const credentials = JSON.stringify({ claudeAiOauth: { accessToken: " token-1 ", subscriptionType: "max" } });

  function deps(overrides: Partial<ClaudeLimitDeps> & { status?: number; body?: unknown } = {}) {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const value: ClaudeLimitDeps = {
      platform: "linux",
      home: "/home/me",
      env: {},
      now: () => Date.now(),
      readFile: async (path) => {
        if (path === join("/home/me/.claude", ".credentials.json")) return credentials;
        throw new Error("ENOENT");
      },
      keychain: async () => undefined,
      fetch: (async (url: string, init: RequestInit) => {
        calls.push({ url, headers: init.headers as Record<string, string> });
        return new Response(JSON.stringify(overrides.body ?? { five_hour: { utilization: 10 } }), {
          status: overrides.status ?? 200,
        });
      }) as typeof fetch,
      ...overrides,
    };
    return { value, calls };
  }

  it("sends the saved token only to Anthropic, with Claude Code's headers", async () => {
    const { value, calls } = deps();
    const read = await readClaudeLimits(undefined, value);
    expect(read).toMatchObject({ state: "ok", plan: "max" });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://api.anthropic.com/api/oauth/usage");
    expect(calls[0]?.headers).toMatchObject({
      Authorization: "Bearer token-1",
      "anthropic-beta": "oauth-2025-04-20",
      "User-Agent": expect.stringMatching(/^claude-code\//u),
    });
  });

  it("is signed out without a saved token and never calls Anthropic", async () => {
    const { value, calls } = deps();
    const read = await readClaudeLimits("/accounts/work", value);
    expect(read.state).toBe("signed-out");
    expect(calls).toHaveLength(0);
  });

  it("looks in the Keychain on macOS under the account's own name", async () => {
    const found: string[] = [];
    const { value } = deps({
      platform: "darwin",
      keychain: async (service) => {
        found.push(service);
        return credentials;
      },
    });
    const read = await readClaudeLimits("/accounts/work", value);
    const hash = createHash("sha256").update("/accounts/work").digest("hex").slice(0, 8);
    expect(found).toEqual([`Claude Code-credentials-${hash}`]);
    expect(read.state).toBe("ok");
  });

  it("hides a sign-in that cannot read usage, such as a setup token", async () => {
    const { value } = deps({
      status: 403,
      body: { error: { message: "OAuth token does not meet scope requirement user:profile" } },
    });
    expect((await readClaudeLimits(undefined, value)).state).toBe("unavailable");
  });

  it("waits as long as Anthropic asks, within bounds", async () => {
    const limited = (retryAfter: string) =>
      deps({
        fetch: (async () =>
          new Response("{}", { status: 429, headers: { "retry-after": retryAfter } })) as typeof fetch,
      }).value;
    expect((await readClaudeLimits(undefined, limited("3600"))).retryAfterMs).toBe(3_600_000);
    expect((await readClaudeLimits(undefined, limited("5"))).retryAfterMs).toBe(CLAUDE_BACKOFF_MS);
    expect((await readClaudeLimits(undefined, limited("999999"))).retryAfterMs).toBe(24 * 3_600_000);
  });

  it("reports an expired sign-in", async () => {
    const { value } = deps({ status: 401 });
    expect((await readClaudeLimits(undefined, value)).state).toBe("expired");
  });

  it("backs off when Anthropic limits the checks", async () => {
    const { value } = deps({ status: 429 });
    expect(await readClaudeLimits(undefined, value)).toMatchObject({
      state: "error",
      retryAfterMs: CLAUDE_BACKOFF_MS,
    });
  });
});

describe("PlanLimits", () => {
  const usual: LimitTarget = { provider: "codex", accountId: "usual" };
  const ok = (usedPercent: number): LimitRead => ({
    state: "ok",
    windows: [{ durationMinutes: 300, usedPercent }],
  });

  function service(reads: LimitRead[], targets: LimitTarget[] = [usual]) {
    let clock = 1_000_000;
    let calls = 0;
    const limits = new PlanLimits({
      targets: async () => targets,
      read: async () => reads[Math.min(calls++, reads.length - 1)] as LimitRead,
      now: () => clock,
    });
    return {
      limits,
      calls: () => calls,
      advance: (ms: number) => {
        clock += ms;
      },
    };
  }

  describe("useReset", () => {
    function resettable(useReset: ResetUser) {
      const reads = [ok(95), ok(0)];
      let calls = 0;
      return new PlanLimits({
        targets: async () => [usual],
        read: async () => reads[Math.min(calls++, 1)] as LimitRead,
        useReset,
        now: () => 1_000_000,
      });
    }

    it("reads the limits again at once, though they were just read", async () => {
      const limits = resettable(async () => "reset");
      await limits.read();
      const result = await limits.useReset(usual);
      expect(result).toMatchObject({ outcome: "reset", reading: { windows: [{ usedPercent: 0 }] } });
    });

    it("spends one reset for two requests at once", async () => {
      const use = vi.fn<ResetUser>(async () => "reset");
      const limits = resettable(use);
      await Promise.all([limits.useReset(usual), limits.useReset(usual)]);
      expect(use).toHaveBeenCalledTimes(1);
    });

    it("retries an unconfirmed reset under the same key, and uses a new key after an answer", async () => {
      const keys: string[] = [];
      const limits = resettable(async (_, key) => {
        keys.push(key);
        if (keys.length === 1) throw new Error("no answer");
        return "reset";
      });
      await expect(limits.useReset(usual)).rejects.toThrow();
      await limits.useReset(usual);
      await limits.useReset(usual);
      expect(keys[1]).toBe(keys[0]);
      expect(keys[2]).not.toBe(keys[0]);
    });

    it("refuses a login it does not know and a provider without resets", async () => {
      const use = vi.fn<ResetUser>(async () => undefined);
      const limits = resettable(use);
      expect(await limits.useReset({ provider: "codex", accountId: "gone" })).toBeUndefined();
      expect(use).not.toHaveBeenCalled();
      expect(await limits.useReset(usual)).toBeUndefined();
    });
  });

  it("reuses a fresh reading", async () => {
    const { limits, calls, advance } = service([ok(10), ok(20)]);
    expect((await limits.read()).readings[0]?.windows[0]?.usedPercent).toBe(10);
    advance(LIMITS_FRESH_MS - 1);
    await limits.read();
    expect(calls()).toBe(1);
    advance(1);
    expect((await limits.read()).readings[0]?.windows[0]?.usedPercent).toBe(20);
  });

  it("lets a refresh read again only after a minute", async () => {
    const { limits, calls, advance } = service([ok(10), ok(20)]);
    await limits.read();
    await limits.read(true);
    expect(calls()).toBe(1);
    advance(LIMITS_MIN_REFRESH_MS);
    await limits.read(true);
    expect(calls()).toBe(2);
  });

  it("keeps the last windows when a read fails", async () => {
    const { limits, advance } = service([ok(10), { state: "error", message: "Down.", windows: [] }]);
    await limits.read();
    advance(LIMITS_FRESH_MS);
    const [reading] = (await limits.read()).readings;
    expect(reading).toMatchObject({ state: "error", message: "Down.", windows: [{ usedPercent: 10 }] });
    expect(reading?.checkedAt).toBe(new Date(1_000_000).toISOString());
  });

  it("reads again just after a window resets", async () => {
    const soon = new Date(1_000_000 + 2 * 60_000).toISOString();
    const { limits, calls, advance } = service([
      { state: "ok", windows: [{ durationMinutes: 300, usedPercent: 99, resetsAt: soon }] },
      ok(0),
    ]);
    await limits.read();
    advance(2 * 60_000);
    await limits.read();
    expect(calls()).toBe(1);
    advance(15_000);
    expect((await limits.read()).readings[0]?.windows[0]?.usedPercent).toBe(0);
  });

  it("waits out a backoff even on refresh", async () => {
    const { limits, calls, advance } = service([{ state: "error", windows: [], retryAfterMs: 15 * 60_000 }, ok(1)]);
    await limits.read();
    advance(LIMITS_MIN_REFRESH_MS * 2);
    await limits.read(true);
    expect(calls()).toBe(1);
  });

  it("asks again after a turn ends, but not within a minute or a wait the provider asked for", async () => {
    const { limits, calls, advance } = service([ok(10), ok(20), { ...ok(30), retryAfterMs: 10 * 60_000 }, ok(40)]);
    await limits.read();
    advance(10_000);
    limits.noteTurnEnded(usual);
    await limits.read();
    expect(calls()).toBe(1);
    advance(LIMITS_MIN_REFRESH_MS);
    expect((await limits.read()).readings[0]?.windows[0]?.usedPercent).toBe(20);
    advance(LIMITS_MIN_REFRESH_MS);
    limits.noteTurnEnded({ provider: "codex", accountId: "other" });
    await limits.read();
    expect(calls()).toBe(2);
    limits.noteTurnEnded(usual);
    advance(5_000);
    await limits.read();
    limits.noteTurnEnded(usual);
    advance(LIMITS_MIN_REFRESH_MS * 2);
    await limits.read();
    expect(calls()).toBe(3);
  });

  it("follows the turns of the login a chat runs on", async () => {
    let publish: (envelope: never) => void = () => undefined;
    const ended: unknown[] = [];
    const stop = vi.fn();
    const threads = [
      { threadId: "t1", provider: "codex", accountId: "acc" },
      { threadId: "t2", provider: "copilot" },
    ];
    followTurns(
      {
        subscribe: (listener: (envelope: never) => void) => {
          publish = listener;
          return stop;
        },
        projection: async () => ({ threads }),
      } as never,
      { noteTurnEnded: (login) => void ended.push(login) },
    );
    for (const [threadId, status] of [
      ["t1", "working"],
      ["t2", "idle"],
      ["t1", "idle"],
    ])
      publish({ event: { type: "thread.status.changed", threadId, status } } as never);
    await vi.waitFor(() => expect(ended).toEqual([{ provider: "codex", accountId: "acc" }]));
  });

  it("shares one read between callers and survives a reader that throws", async () => {
    let calls = 0;
    const limits = new PlanLimits({
      targets: async () => [usual],
      read: async () => {
        calls += 1;
        throw new Error("boom");
      },
    });
    const [first, second] = await Promise.all([limits.read(), limits.read()]);
    expect(calls).toBe(1);
    expect(first.readings[0]?.state).toBe("error");
    expect(second.readings[0]?.state).toBe("error");
  });

  it("retries transient errors quickly with exponential backoff instead of waiting 5 minutes", async () => {
    const err: LimitRead = { state: "error", message: "Offline.", windows: [] };
    const { limits, calls, advance } = service([err, err, ok(42)]);
    expect((await limits.read()).readings[0]?.state).toBe("error");
    advance(LIMITS_ERROR_RETRY_MS - 1);
    await limits.read();
    expect(calls()).toBe(1);
    advance(1);
    expect((await limits.read()).readings[0]?.state).toBe("error");
    expect(calls()).toBe(2);
    // Second consecutive failure backs off to 2x LIMITS_ERROR_RETRY_MS.
    advance(LIMITS_ERROR_RETRY_MS);
    await limits.read();
    expect(calls()).toBe(2);
    advance(LIMITS_ERROR_RETRY_MS);
    expect((await limits.read()).readings[0]).toMatchObject({ state: "ok", windows: [{ usedPercent: 42 }] });
    expect(calls()).toBe(3);
  });

  it("retries an errored or expired reading immediately on refresh", async () => {
    const { limits, calls } = service([{ state: "error", message: "Offline.", windows: [] }, ok(15)]);
    expect((await limits.read()).readings[0]?.state).toBe("error");
    expect((await limits.read(true)).readings[0]).toMatchObject({ state: "ok", windows: [{ usedPercent: 15 }] });
    expect(calls()).toBe(2);
  });

  it("drops a local timeout backoff across system sleep, while keeping HTTP 429 rate-limit backoffs", async () => {
    let clock = 1_000_000;
    let calls = 0;
    const timeoutLimits = new PlanLimits({
      targets: async () => [usual],
      now: () => clock,
      read: async () => {
        calls += 1;
        if (calls === 1) {
          clock += 180_000;
          return {
            state: "error",
            message: "Timed out.",
            windows: [],
            retryAfterMs: 15 * 60_000,
            retryAfterKind: "timeout",
          };
        }
        return ok(25);
      },
    });
    expect((await timeoutLimits.read()).readings[0]?.state).toBe("error");
    clock += LIMITS_ERROR_RETRY_MS;
    expect((await timeoutLimits.read()).readings[0]).toMatchObject({ state: "ok", windows: [{ usedPercent: 25 }] });
    expect(calls).toBe(2);

    let rateClock = 1_000_000;
    let rateCalls = 0;
    const rateLimits = new PlanLimits({
      targets: async () => [usual],
      now: () => rateClock,
      read: async () => {
        rateCalls += 1;
        if (rateCalls === 1) {
          rateClock += 120_000;
          return { state: "error", message: "Rate limited.", windows: [], retryAfterMs: 10 * 60_000 };
        }
        return ok(30);
      },
    });
    expect((await rateLimits.read()).readings[0]?.state).toBe("error");
    rateClock += LIMITS_ERROR_RETRY_MS;
    expect((await rateLimits.read(true)).readings[0]?.state).toBe("error");
    expect(rateCalls).toBe(1);
  });

  it("only returns partial results when partial: true is requested; complete reads wait for all targets", async () => {
    const claude: LimitTarget = { provider: "claude-code", accountId: "usual" };
    const agy: LimitTarget = { provider: "antigravity", accountId: "usual" };
    let finishAgy!: (read: LimitRead) => void;
    const limits = new PlanLimits({
      targets: async () => [claude, agy],
      waitMs: 25,
      read: async (target) => {
        if (target.provider === "claude-code") return ok(12);
        return new Promise<LimitRead>((resolve) => {
          finishAgy = resolve;
        });
      },
    });
    const partial = await limits.read(false, { partial: true });
    expect(partial.pending).toBe(true);
    expect(partial.readings).toHaveLength(1);
    expect(partial.readings[0]?.provider).toBe("claude-code");

    const completePromise = limits.read();
    finishAgy(ok(55));
    const complete = await completePromise;
    expect(complete.pending).toBeUndefined();
    expect(complete.readings.map((reading) => reading.provider)).toEqual(["claude-code", "antigravity"]);
  });

  it("waits a little for a login that was never read, and not for one that was", async () => {
    let clock = 0;
    let finish: Array<(read: LimitRead) => void> = [];
    const limits = new PlanLimits({
      targets: async () => [usual],
      now: () => clock,
      waitMs: 5,
      read: () => new Promise<LimitRead>((resolve) => finish.push(resolve)),
    });
    expect((await limits.readKnown(20)).readings).toEqual([]);
    const known = limits.readKnown(5_000);
    setTimeout(() => finish[0]?.(ok(97)), 20);
    expect((await known).readings[0]?.windows[0]?.usedPercent).toBe(97);
    // Its reading is old by now and the next one never comes: the old one is given without the wait.
    clock += 60 * 60_000;
    finish = [];
    const asked = performance.now();
    expect((await limits.readKnown(5_000)).readings[0]?.windows[0]?.usedPercent).toBe(97);
    expect(performance.now() - asked).toBeLessThan(2_000);
  });

  it("seeds recent disk-cached readings, skips stale or reset windows, and preserves last-good windows on partial error", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zli-limits-cache-"));
    try {
      const now = Date.parse("2026-06-01T12:00:00.000Z");
      const cachePath = join(dir, "plan-limits-cache.json");
      await writeFile(
        cachePath,
        JSON.stringify([
          {
            provider: "codex",
            accountId: "usual",
            state: "ok",
            checkedAt: new Date(now - 60_000).toISOString(),
            windows: [
              { durationMinutes: 300, usedPercent: 33, resetsAt: new Date(now + 3_600_000).toISOString() },
              { durationMinutes: 10_080, usedPercent: 99, resetsAt: new Date(now - 1_000).toISOString() },
            ],
          },
          {
            provider: "claude-code",
            accountId: "usual",
            state: "ok",
            checkedAt: new Date(now - 48 * 3_600_000).toISOString(),
            windows: [{ durationMinutes: 300, usedPercent: 80 }],
          },
        ]),
        "utf8",
      );
      const claude: LimitTarget = { provider: "claude-code", accountId: "usual" };
      let finishCodex!: (read: LimitRead) => void;
      const limits = new PlanLimits({
        targets: async () => [usual, claude],
        now: () => now,
        waitMs: 25,
        cachePath,
        read: (target) => {
          if (target.provider === "claude-code") return Promise.resolve(ok(18));
          return new Promise<LimitRead>((resolve) => {
            finishCodex = resolve;
          });
        },
      });
      const first = await limits.read(false, { partial: true });
      expect(first.pending).toBe(true);
      // Stale claude cache entry (>24h) was skipped so live 18% wins; codex shows only its un-reset 33% window.
      const codexFirst = first.readings.find((r) => r.provider === "codex");
      expect(codexFirst?.windows).toEqual([
        { durationMinutes: 300, usedPercent: 33, resetsAt: new Date(now + 3_600_000).toISOString() },
      ]);

      // Even if codex fails after claude succeeds, its last-good windows stay in disk cache.
      finishCodex({ state: "error", message: "Offline.", windows: [] });
      await limits.read();
      await new Promise((resolve) => setTimeout(resolve, 600));
      const saved = JSON.parse(await readFile(cachePath, "utf8")) as Array<{ provider: string; windows: unknown[] }>;
      expect(saved.map((entry) => entry.provider).sort()).toEqual(["claude-code", "codex"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("returns cached readings while target discovery is still running", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zli-limits-cache-"));
    try {
      const cachePath = join(dir, "plan-limits-cache.json");
      await writeFile(
        cachePath,
        JSON.stringify([
          {
            provider: "codex",
            accountId: "usual",
            state: "ok",
            checkedAt: new Date(Date.now() - 60_000).toISOString(),
            windows: [
              { durationMinutes: 300, usedPercent: 33, resetsAt: new Date(Date.now() + 3_600_000).toISOString() },
            ],
          },
        ]),
        "utf8",
      );
      let releaseTargets!: (targets: LimitTarget[]) => void;
      const once = new Promise<LimitTarget[]>((resolve) => (releaseTargets = resolve));
      const limits = new PlanLimits({
        targets: () => once,
        waitMs: 25,
        cachePath,
        read: () => Promise.resolve(ok(44)),
      });
      const first = await limits.read(false, { partial: true });
      expect(first.pending).toBe(true);
      expect(first.readings[0]?.windows[0]?.usedPercent).toBe(33);

      releaseTargets([usual]);
      const second = await limits.read();
      expect(second.pending).toBeUndefined();
      expect(second.readings[0]).toMatchObject({ state: "ok", windows: [{ usedPercent: 44 }] });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("shares the disk-cache load so concurrent startup reads keep the seed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zli-limits-cache-"));
    try {
      const cachePath = join(dir, "plan-limits-cache.json");
      await writeFile(
        cachePath,
        JSON.stringify([
          {
            provider: "codex",
            accountId: "usual",
            state: "ok",
            checkedAt: new Date(Date.now() - 60_000).toISOString(),
            windows: [{ durationMinutes: 300, usedPercent: 48 }],
          },
        ]),
        "utf8",
      );
      const limits = new PlanLimits({
        targets: async () => [usual],
        cachePath,
        read: async () => ({ state: "error", message: "Offline.", windows: [] }),
      });
      const [first, second] = await Promise.all([limits.read(), limits.read()]);
      // A failed read keeps the seeded windows instead of wiping them for whichever caller would
      // otherwise have missed the cache load.
      for (const result of [first, second]) {
        expect(result.readings[0]).toMatchObject({ state: "error", windows: [{ usedPercent: 48 }] });
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("never waits longer than a local timeout backoff dropped because the read spanned a sleep", async () => {
    let clock = 1_000_000;
    let calls = 0;
    const limits = new PlanLimits({
      targets: async () => [usual],
      now: () => clock,
      read: async () => {
        calls += 1;
        clock += 180_000;
        return {
          state: "error",
          message: "Timed out.",
          windows: [],
          retryAfterMs: 120_000,
          retryAfterKind: "timeout",
        };
      },
    });
    for (let i = 0; i < 5; i += 1) {
      await limits.read();
      clock += 125_000;
    }
    // The fifth consecutive failure would back off 240 s without the cap; the 120 s timeout it
    // replaces is the longest it may wait.
    expect((await limits.read()).readings[0]?.state).toBe("error");
    expect(calls).toBe(6);
  });

  it("does not persist an expired sign-in's old windows to the disk cache", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zli-limits-cache-"));
    try {
      const cachePath = join(dir, "plan-limits-cache.json");
      let clock = 1_000_000;
      let calls = 0;
      const limits = new PlanLimits({
        targets: async () => [usual],
        now: () => clock,
        cachePath,
        read: async () => (calls++ === 0 ? ok(33) : { state: "expired", message: "Stale.", windows: [] }),
      });
      await limits.read();
      await savedLogins(cachePath, ["codex"]);
      clock += 5 * 60_000;
      await limits.read();
      await savedLogins(cachePath, []);
      // A restarted instance must not restore the expired login from disk.
      const restarted = new PlanLimits({
        targets: async () => [usual],
        now: () => clock,
        cachePath,
        waitMs: 10,
        read: () => new Promise(() => undefined),
      });
      expect(await restarted.read(false, { partial: true })).toEqual({ readings: [], pending: true });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("preserves an explicit refresh when slow discovery finishes on a subsequent poll", async () => {
    let clock = 1_000_000;
    let reads = 0;
    let discoveryCalls = 0;
    let releaseDiscovery: ((targets: LimitTarget[]) => void) | undefined;
    const limits = new PlanLimits({
      targets: () => {
        discoveryCalls += 1;
        if (discoveryCalls === 1) return Promise.resolve([usual]);
        return new Promise((resolve) => {
          releaseDiscovery = resolve;
        });
      },
      now: () => clock,
      waitMs: 10,
      read: async () => ok(++reads * 10),
    });
    expect((await limits.read(false, { partial: true })).readings[0]?.windows[0]?.usedPercent).toBe(10);
    // Advance past the 60 s refresh floor (still inside the 5 min fresh window).
    clock += 90_000;
    const pendingRefresh = await limits.read(true, { partial: true });
    expect(pendingRefresh.pending).toBe(true);
    // Discovery resolves and the caller follows up with a normal partial poll (refresh: false).
    releaseDiscovery?.([usual]);
    const settled = await limits.read(false, { partial: true });
    expect(settled.pending).toBeUndefined();
    expect(settled.readings[0]?.windows[0]?.usedPercent).toBe(20);
    expect(discoveryCalls).toBe(2);
  });

  it("does not shorten local timeout backoff for awake combined CLI fallback durations", async () => {
    let clock = 1_000_000;
    let calls = 0;
    const limits = new PlanLimits({
      targets: async () => [usual],
      now: () => clock,
      read: async () => {
        calls += 1;
        clock += 70_000;
        return {
          state: "error",
          message: "Timed out.",
          windows: [],
          retryAfterMs: 120_000,
          retryAfterKind: "timeout",
        };
      },
    });
    await limits.read();
    clock += 60_000;
    await limits.read(true);
    expect(calls).toBe(1);
    clock += 60_000;
    await limits.read();
    expect(calls).toBe(2);
  });

  it("persists cache pruning and stops removed in-flight targets from repopulating the cache", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zli-limits-prune-"));
    try {
      const cachePath = join(dir, "plan-limits-cache.json");
      const claude: LimitTarget = { provider: "claude-code", accountId: "usual" };
      const codex: LimitTarget = { provider: "codex", accountId: "usual" };
      const clock = 1_000_000;
      let active: LimitTarget[] = [claude, codex];
      let finishRemovedCodex: ((read: LimitRead) => void) | undefined;
      let codexCalls = 0;

      const limits = new PlanLimits({
        targets: async () => active,
        now: () => clock,
        cachePath,
        waitMs: 10,
        read: async (target) => {
          if (target.provider === "codex") {
            codexCalls += 1;
            if (codexCalls === 2) {
              return new Promise((resolve) => {
                finishRemovedCodex = resolve;
              });
            }
          }
          return ok(target.provider === "claude-code" ? 15 : 40);
        },
      });
      await limits.read();
      await savedLogins(cachePath, ["claude-code", "codex"]);

      // Start a refresh for codex, then remove codex from targets while that fetch is still in flight.
      await limits.read(true, { partial: true });
      active = [claude];
      const pruned = await limits.read();
      expect(pruned.readings.map((r) => r.provider)).toEqual(["claude-code"]);
      await savedLogins(cachePath, ["claude-code"]);
      // Let the removed codex fetch resolve; it must not repopulate the cache.
      finishRemovedCodex?.(ok(55));
      await new Promise((resolve) => setTimeout(resolve, 600));

      const restarted = new PlanLimits({
        targets: async () => [claude],
        now: () => clock,
        cachePath,
        waitMs: 10,
        read: () => new Promise(() => undefined),
      });
      const seeded = await restarted.read(false, { partial: true });
      expect(seeded.readings.map((r) => r.provider)).toEqual(["claude-code"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("subtracts discovery time from the partial reader wait budget", async () => {
    let clock = 1_000_000;
    const limits = new PlanLimits({
      targets: async () => {
        clock += 200;
        return [usual];
      },
      now: () => clock,
      waitMs: 100,
      read: () => new Promise(() => undefined),
    });
    const start = Date.now();
    const result = await limits.read(false, { partial: true });
    expect(result).toEqual({ readings: [], pending: true });
    // Because discovery already exceeded waitMs according to the clock, the reader race returns immediately.
    expect(Date.now() - start).toBeLessThan(80);
  });
});
