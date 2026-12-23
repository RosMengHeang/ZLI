// @vitest-environment jsdom

import { DEFAULT_USAGE_SETTINGS, type PlanLimitReading, type UsageReport, type UsageSettings } from "@zli-v2/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetPlanLimitsStore } from "../limits/limits.js";
import type { ZliBridge } from "../runtime/bridge.js";
import { RuntimeProvider } from "../runtime/RuntimeProvider.js";
import { chartBars, formatAge, formatUsd, shortDate, USAGE_LIVE_MS } from "../usage/usageReport.js";
import { UsageSection } from "./UsageSection.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  act(() => resetPlanLimitsStore());
});

const tokens = (input: number, output: number, cacheRead = 0, cacheWrite = 0) => ({
  input,
  output,
  cacheRead,
  cacheWrite,
  reasoning: 0,
});

const extra = { premiumUsd: 0, cacheSavingsUsd: 0, reportedUsd: 0 };
const modelExtra = { ...extra, customPrice: false, mappedFrom: [] };

function report(overrides: Partial<UsageReport> = {}): UsageReport {
  return {
    range: "30d",
    timeZone: "UTC",
    resolution: "day",
    from: "2026-11-20",
    to: "2026-11-21",
    days: [
      { date: "2026-11-20", tokens: 0, costUsd: 0, providers: [] },
      {
        date: "2026-11-21",
        tokens: 2_101_000,
        costUsd: 4.5,
        providers: [
          { provider: "claude-code", tokens: 1_100_000, costUsd: 4.5 },
          { provider: "codex", tokens: 1_001_000, costUsd: 0 },
        ],
      },
    ],
    providers: [
      {
        provider: "claude-code",
        tokens: tokens(100_000, 0, 1_000_000),
        costUsd: 4.5,
        unpricedTokens: 0,
        requests: 12,
        ...extra,
      },
      {
        provider: "codex",
        tokens: tokens(1_000_000, 1_000),
        costUsd: 0,
        unpricedTokens: 1_001_000,
        requests: 3,
        ...extra,
      },
    ],
    models: [
      {
        provider: "claude-code",
        model: "claude-opus-5-5",
        tokens: tokens(100_000, 0, 1_000_000),
        costUsd: 4.5,
        unpricedTokens: 0,
        requests: 12,
        priced: true,
        ...modelExtra,
      },
      {
        provider: "codex",
        model: "gpt-9-mystery",
        tokens: tokens(1_000_000, 1_000),
        costUsd: 0,
        unpricedTokens: 1_001_000,
        requests: 3,
        priced: false,
        ...modelExtra,
      },
    ],
    totals: {
      tokens: tokens(1_100_000, 1_000, 1_000_000),
      costUsd: 4.5,
      unpricedTokens: 1_001_000,
      requests: 15,
      ...extra,
    },
    files: 4,
    savedFiles: 0,
    sources: [],
    prices: { source: "builtin" },
    generatedAt: "2026-11-21T12:00:00.000Z",
    ...overrides,
  };
}

type Reply = { accepted: true; result: unknown } | { accepted: false; error: { code: string; message: string } };

type SentCommand = { type: string; range: string; timeZone?: string; settings?: UsageSettings };

async function render(
  reply: (command: { type: string; range: string }) => Reply | Promise<Reply>,
  options: { settings?: UsageSettings; readings?: PlanLimitReading[] } = {},
) {
  const sent: SentCommand[] = [];
  const saved: UsageSettings[] = [];
  let settings = options.settings ?? DEFAULT_USAGE_SETTINGS;
  const dispatch = vi.fn(async (request: { commandId: string; command: SentCommand }) => {
    const command = request.command;
    if (command.type === "usage.settings.read")
      return { commandId: request.commandId, accepted: true, result: settings };
    if (command.type === "usage.settings.save" && command.settings) {
      settings = command.settings;
      saved.push(settings);
      return { commandId: request.commandId, accepted: true, result: settings };
    }
    if (command.type === "limits.read")
      return { commandId: request.commandId, accepted: true, result: { readings: options.readings ?? [] } };
    if (command.type === "accounts.list")
      return { commandId: request.commandId, accepted: true, result: { accounts: [], defaults: {} } };
    sent.push(command);
    return { commandId: request.commandId, ...(await reply(command)) };
  });
  const bridge = {
    runtime: { getProjection: async () => undefined, onProjection: () => () => undefined, dispatch },
  } as unknown as ZliBridge;
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <RuntimeProvider bridge={bridge}>
        <UsageSection projection={undefined} />
      </RuntimeProvider>,
    );
  });
  return { container, sent, saved };
}

const totals = (container: HTMLElement) =>
  Object.fromEntries(
    [...container.querySelectorAll(".usage-report-total")].map((item) => [
      item.querySelector("dt")?.textContent,
      item.querySelector("dd")?.textContent,
    ]),
  );

const press = async (container: HTMLElement, label: string) => {
  const button = [...container.querySelectorAll<HTMLButtonElement>(".segmented-item")].find(
    (item) => item.textContent === label,
  );
  await act(async () => button?.click());
};

describe("Usage page", () => {
  it("shows a skeleton while the initial report is loading", async () => {
    let resolve!: (reply: Reply) => void;
    const pending = new Promise<Reply>((next) => {
      resolve = next;
    });
    const { container } = await render(() => pending);
    const skeleton = container.querySelector(".usage-skeleton");
    expect(skeleton?.getAttribute("role")).toBe("status");
    expect(skeleton?.getAttribute("aria-busy")).toBe("true");
    expect(skeleton?.textContent).toContain("Reading session logs");
    await act(async () => {
      resolve({ accepted: true, result: report() });
      await pending;
    });
    expect(container.querySelector(".usage-skeleton")).toBeNull();
    expect(totals(container).Cost).toBe("$4.50");
  });

  it("shows totals, the daily chart, and tables by agent and model", async () => {
    const { container, sent } = await render(() => ({ accepted: true, result: report() }));
    expect(sent[0]).toMatchObject({ type: "usage.read", range: "30d" });
    expect(totals(container)).toEqual({
      Cost: "$4.50",
      Tokens: "2.1M",
      Input: "1.1M",
      Output: "1k",
      "Cache read": "1M",
      "Cache write": "0",
    });
    expect(container.textContent).toContain("Cost leaves out 1M tokens from models without a known price.");
    expect(container.querySelectorAll(".usage-chart-bar")).toHaveLength(2);
    expect(container.querySelector(".usage-chart-detail")?.textContent).toContain("Nov 21");

    const modelRows = [...container.querySelectorAll(".usage-report-table")][1]?.querySelectorAll("tbody tr");
    expect([...(modelRows ?? [])].map((row) => row.querySelectorAll("td")[4]?.textContent)).toEqual([
      "$4.50",
      "Unknown",
    ]);
    expect(container.textContent).toContain("Unknown means no price is listed for that model.");
    expect(container.textContent).toContain("Prices come from ZLI's own list");
  });

  it("shows the fast mode extra, cache savings, reported cost, deleted logs, and where history starts", async () => {
    const { container } = await render(() => ({
      accepted: true,
      result: report({
        range: "all",
        historyFrom: "2026-11-20",
        savedFiles: 3,
        totals: {
          tokens: tokens(1_100_000, 1_000, 1_000_000),
          costUsd: 4.5,
          unpricedTokens: 0,
          requests: 15,
          premiumUsd: 1.25,
          cacheSavingsUsd: 9,
          reportedUsd: 2,
        },
        prices: { source: "live", fetchedAt: "2026-11-21T08:00:00.000Z" },
      }),
    }));
    expect(totals(container)).toMatchObject({ "Fast mode extra": "$1.25", "Saved by cache": "$9.00" });
    expect(container.textContent).toContain("$2.00 of the cost is the figure the agents wrote in their own logs");
    expect(container.textContent).toContain("Includes use from 3 log files that the agents have since deleted.");
    expect(container.textContent).toContain("Saved history on this computer starts Nov 20.");
    expect(container.textContent).toContain("Prices come from LiteLLM's public price list, fetched Nov 21.");
  });

  it("sets a model's price and maps one model to another from the model table", async () => {
    const { container, saved } = await render(() => ({ accepted: true, result: report() }));
    const setPrice = container.querySelector<HTMLButtonElement>('[aria-label="Set price for gpt-9-mystery"]');
    await act(async () => setPrice?.click());
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog?.textContent).toContain("gpt-9-mystery");
    const inputs = [...(dialog?.querySelectorAll<HTMLInputElement>("input") ?? [])];
    const type = async (input: HTMLInputElement | undefined, value: string) => {
      if (!input) return;
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        setter?.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    await type(inputs[0], "2");
    await type(inputs[1], "8");
    const saveButton = [...(dialog?.querySelectorAll("button") ?? [])].find((button) => button.textContent === "Save");
    await act(async () => saveButton?.click());
    expect(saved.at(-1)?.prices).toEqual({ "gpt-9-mystery": { input: 2, output: 8 } });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("answers today, this week, and this month first, and says how fresh they are", async () => {
    const spend = (costUsd: number) => ({
      tokens: tokens(1_000, 0),
      costUsd,
      unpricedTokens: 0,
      requests: 2,
      ...extra,
    });
    const now = new Date();
    const { container } = await render(() => ({
      accepted: true,
      result: report({
        generatedAt: now.toISOString(),
        lastRequestAt: new Date(now.getTime() - 90_000).toISOString(),
        glance: {
          today: { from: "2026-11-21", ...spend(1) },
          week: { from: "2026-11-16", ...spend(2) },
          month: { from: "2026-11-01", ...spend(3) },
        },
      }),
    }));
    const costs = [...container.querySelectorAll(".usage-now-cost")].map((cost) => cost.textContent);
    expect(costs).toEqual(["$1.00", "$2.00", "$3.00"]);
    expect(container.querySelector(".usage-now-fresh")?.textContent).toBe(
      "Checked just now. Newest request 1m ago. Cost is an estimate at API list prices.",
    );
  });

  it("keeps reading while in view, stops when hidden, and says when its numbers went old", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-11-21T12:00:00.000Z") });
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    try {
      const spend = { tokens: tokens(1, 0), costUsd: 1, unpricedTokens: 0, requests: 1, ...extra };
      const period = { from: "2026-11-21", ...spend };
      const { container, sent } = await render(() => ({
        accepted: true,
        result: report({
          glance: { today: period, week: period, month: period },
          generatedAt: new Date().toISOString(),
        }),
      }));
      expect(sent).toHaveLength(1);
      await act(async () => vi.advanceTimersByTimeAsync(USAGE_LIVE_MS));
      expect(sent).toHaveLength(2);
      visibility.mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      await act(async () => vi.advanceTimersByTimeAsync(60_000));
      expect(sent).toHaveLength(2);
      expect(container.querySelector(".usage-now-fresh")?.textContent).toContain("Not updating.");
      visibility.mockReturnValue("visible");
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
        await vi.advanceTimersByTimeAsync(1_000);
      });
      expect(container.querySelector(".usage-now-fresh")?.textContent).toContain("Checked just now.");
    } finally {
      visibility.mockRestore();
      vi.useRealTimers();
    }
  });

  it("shows what is left on a plan and when it resets, and marks numbers from a failed check as old", async () => {
    const reading = (overrides: Partial<PlanLimitReading>): PlanLimitReading => ({
      provider: "claude-code",
      accountId: "usual",
      state: "ok",
      plan: "max",
      windows: [
        { durationMinutes: 300, usedPercent: 62, resetsAt: new Date(Date.now() + 2 * 60 * 60_000).toISOString() },
      ],
      checkedAt: new Date().toISOString(),
      ...overrides,
    });
    const { container } = await render(() => ({ accepted: true, result: report() }), {
      readings: [
        reading({}),
        reading({ provider: "codex", state: "error", checkedAt: new Date(Date.now() - 20 * 60_000).toISOString() }),
      ],
    });
    const [claude, codex] = [...container.querySelectorAll(".plan-left")];
    expect(claude?.textContent).toContain("38% left");
    expect(claude?.textContent).toContain("Resets in 2h");
    expect(claude?.textContent).toContain("Checked just now");
    expect(codex?.classList.contains("is-old")).toBe(true);
    expect(codex?.textContent).toContain("Old numbers, checked 20m ago");
  });

  it("lists every folder and home, turns one off, and names agents it cannot count", async () => {
    const row = { tokens: tokens(5, 0), costUsd: 1, unpricedTokens: 0, requests: 1, ...extra };
    const { container, saved } = await render(() => ({
      accepted: true,
      result: report({
        folders: [
          { provider: "claude-code", dir: "/home/dev/.claude", origin: "default", files: 2, on: true },
          { provider: "claude-code", dir: "/home/dev/.work", origin: "detected", files: 3, on: true },
          { provider: "gemini", dir: "/home/dev/.gemini", origin: "default", files: 1, on: true },
        ],
        accounts: [
          { provider: "claude-code", dir: "/home/dev/.claude", origin: "default", billing: "plan", ...row },
          { provider: "claude-code", dir: "/home/dev/.work", origin: "detected", billing: "endpoint", ...row },
        ],
      }),
    }));
    const table = [...container.querySelectorAll(".usage-report-table")][1];
    expect([...(table?.querySelectorAll("tbody th") ?? [])].map((cell) => cell.textContent)).toEqual([
      "Claude Code, Usual loginOn a plan, not billed per token",
      "Claude Code, .workCustom endpoint, billing unknown to ZLI",
    ]);
    expect(container.textContent).toContain("3 files, found by ZLI");
    expect(container.textContent).toContain("no local log with token counts for Cursor");
    const folder = container.querySelector<HTMLInputElement>('[aria-label="Count /home/dev/.work"]');
    await act(async () => folder?.click());
    expect(saved.at(-1)?.offFolders).toEqual(["claude-code:/home/dev/.work"]);
    const gemini = container.querySelector<HTMLInputElement>('[aria-label="Count Gemini"]');
    await act(async () => gemini?.click());
    expect(saved.at(-1)).toMatchObject({ excludedProviders: [], excludedAgents: ["gemini"] });
  });

  it("leaves an agent out and adds a folder to read", async () => {
    const { container, saved } = await render(() => ({
      accepted: true,
      result: report({
        sources: [{ provider: "codex", dir: "/home/dev/.codex/sessions", origin: "default", files: 1 }],
      }),
    }));
    const codex = container.querySelector<HTMLInputElement>('[aria-label="Count Codex"]');
    await act(async () => codex?.click());
    expect(saved.at(-1)?.excludedProviders).toEqual(["codex"]);
    const folder = container.querySelector<HTMLInputElement>('input[placeholder="Folder path"]');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(folder, "~/work-claude/projects");
      folder?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const add = [...container.querySelectorAll("button")].find((button) => button.textContent === "Add");
    await act(async () => add?.click());
    expect(saved.at(-1)?.extraDirs).toEqual([{ provider: "claude-code", dir: "~/work-claude/projects" }]);
  });

  it("asks again when the range changes and switches the chart to tokens", async () => {
    const { container, sent } = await render((command) => ({
      accepted: true,
      result: report({ range: command.range as UsageReport["range"] }),
    }));
    await press(container, "7 days");
    expect(sent.at(-1)).toMatchObject({ range: "7d" });
    await press(container, "Tokens");
    expect(container.querySelector(".usage-report .settings-group-title")?.textContent).toBe("Daily tokens");
    const bar = container.querySelectorAll<HTMLButtonElement>(".usage-chart-bar")[1];
    expect(bar?.getAttribute("aria-label")).toBe("Nov 21: 2.1M");
  });

  it("says when nothing was used, and shows errors with a way to try again", async () => {
    const empty = await render(() => ({
      accepted: true,
      result: report({
        totals: { tokens: tokens(0, 0), costUsd: 0, unpricedTokens: 0, requests: 0, ...extra },
        providers: [],
        models: [],
      }),
    }));
    expect(empty.container.textContent).toContain("No agent use in this range.");
    act(() => root?.unmount());
    document.body.replaceChildren();

    let fail = true;
    const failing = await render(() =>
      fail
        ? { accepted: false, error: { code: "internal", message: "Usage could not be read." } }
        : { accepted: true, result: report() },
    );
    expect(failing.container.querySelector('[role="alert"]')?.textContent).toContain("Usage could not be read.");
    fail = false;
    const retry = [...failing.container.querySelectorAll("button")].find(
      (button) => button.textContent === "Try again",
    );
    await act(async () => retry?.click());
    expect(failing.container.querySelector('[role="alert"]')).toBeNull();
    expect(totals(failing.container).Cost).toBe("$4.50");
  });
});

describe("usage report helpers", () => {
  it("formats dollars for the amount", () => {
    expect(formatUsd(0)).toBe("$0");
    expect(formatUsd(0.004)).toBe("under $0.01");
    expect(formatUsd(443.734)).toBe("$443.73");
    expect(formatUsd(3_442.1)).toBe("$3,442");
    expect(formatAge("2026-01-05T10:00:00.000Z", Date.parse("2026-01-05T10:00:41.000Z"))).toBe("41s ago");
    expect(shortDate("2026-01-05")).toBe("Jan 5");
    expect(shortDate("2026-01-05T14")).toBe("Jan 5, 2 PM");
  });

  it("shows weeks instead of days for long ranges, ending on the last day", () => {
    const days = Array.from({ length: 100 }, (_, index) => ({
      date: new Date(Date.UTC(2026, 0, 1 + index)).toISOString().slice(0, 10),
      tokens: 1,
      costUsd: 1,
      providers: [{ provider: "claude-code" as const, tokens: 1, costUsd: 1 }],
    }));
    const bars = chartBars(days);
    expect(bars).toHaveLength(15);
    expect(bars.at(-1)).toMatchObject({ tokens: 7, costUsd: 7, label: "Apr 4 – Apr 10" });
    expect(bars[0]).toMatchObject({ tokens: 2, label: "Jan 1 – Jan 2" });
    expect(chartBars(days.slice(0, 30))).toHaveLength(30);
  });
});
