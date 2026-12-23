import {
  type RpcResponse,
  type UsageDay,
  type UsageRange,
  UsageReport,
  UsageSettings,
  type UsageTokens,
} from "@zli-v2/contracts";
import { useCallback, useEffect, useState } from "react";

import { makeCommandId } from "../runtime/commandId.js";
import { useRuntime } from "../runtime/RuntimeProvider.js";

type Dispatch = (request: unknown) => Promise<RpcResponse | undefined>;

export const USAGE_RANGE_OPTIONS: readonly { value: UsageRange; label: string }[] = [
  { value: "24h", label: "24 hours" },
  { value: "7d", label: "7 days" },
  { value: "30d", label: "30 days" },
  { value: "90d", label: "90 days" },
  { value: "all", label: "All" },
];

export function localTimeZone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}

export async function readUsageReport(dispatch: Dispatch, range: UsageRange): Promise<UsageReport> {
  const timeZone = localTimeZone();
  const response = await dispatch({
    protocolVersion: 1,
    commandId: makeCommandId(),
    command: { type: "usage.read", range, ...(timeZone ? { timeZone } : {}) },
  });
  if (!response) throw new Error("ZLI is not connected to its runtime.");
  if (!response.accepted) throw new Error(response.error.message);
  const parsed = UsageReport.safeParse(response.result);
  if (!parsed.success) throw new Error("The runtime sent an unexpected reply.");
  return parsed.data;
}

async function sendUsageCommand(dispatch: Dispatch, command: Record<string, unknown>): Promise<unknown> {
  const response = await dispatch({ protocolVersion: 1, commandId: makeCommandId(), command });
  if (!response) throw new Error("ZLI is not connected to its runtime.");
  if (!response.accepted) throw new Error(response.error.message);
  return response.result;
}

export async function readUsageSettings(dispatch: Dispatch): Promise<UsageSettings> {
  const parsed = UsageSettings.safeParse(await sendUsageCommand(dispatch, { type: "usage.settings.read" }));
  if (!parsed.success) throw new Error("The runtime sent unexpected usage settings.");
  return parsed.data;
}

export async function saveUsageSettings(dispatch: Dispatch, settings: UsageSettings): Promise<UsageSettings> {
  const parsed = UsageSettings.safeParse(await sendUsageCommand(dispatch, { type: "usage.settings.save", settings }));
  if (!parsed.success) throw new Error("The runtime sent unexpected usage settings.");
  return parsed.data;
}

export type UsageReportState =
  | { status: "loading"; report?: UsageReport | undefined }
  | { status: "ready"; report: UsageReport }
  | { status: "error"; message: string; report?: UsageReport | undefined };

/** How soon an open page asks again. ZLI then reads only what the logs gained. */
export const USAGE_LIVE_MS = 2_000;
const USAGE_RETRY_MS = 10_000;

/**
 * The report for a range, kept up to date while the page is mounted and the window is in view. The last report stays
 * shown while another range loads and when a read fails.
 */
export function useUsageReport(range: UsageRange): { state: UsageReportState; reload: () => void } {
  const { dispatch } = useRuntime();
  const [state, setState] = useState<UsageReportState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt only triggers a fresh read.
  useEffect(() => {
    let live = true;
    let reading = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const next = (delay: number) => {
      clearTimeout(timer);
      if (live && document.visibilityState !== "hidden") timer = setTimeout(read, delay);
    };
    const read = () => {
      if (reading) return;
      reading = true;
      readUsageReport(dispatch, range).then(
        (report) => {
          reading = false;
          if (!live) return;
          setState({ status: "ready", report });
          next(USAGE_LIVE_MS);
        },
        (error: unknown) => {
          reading = false;
          if (!live) return;
          const message = error instanceof Error ? error.message : String(error);
          setState((current) => ({ status: "error", message, report: current.report }));
          next(USAGE_RETRY_MS);
        },
      );
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") clearTimeout(timer);
      else read();
    };
    setState((current) => ({ status: "loading", report: current.report }));
    read();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      live = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [dispatch, range, attempt]);

  const reload = useCallback(() => setAttempt((value) => value + 1), []);
  return { state, reload };
}

/** The time now, moving once a second while mounted, for ages that count up on screen. */
export function useSecondClock(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/** "just now", "12s ago", "4m ago", "3h ago", or "2d ago". Undefined for a time that cannot be read. */
export function formatAge(iso: string | undefined, now: number): string | undefined {
  const at = iso ? Date.parse(iso) : Number.NaN;
  if (Number.isNaN(at)) return undefined;
  const seconds = Math.max(0, Math.floor((now - at) / 1_000));
  if (seconds < 5) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3_600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3_600)}h ago`;
  return `${Math.floor(seconds / 86_400)}d ago`;
}

/** A page that asks every 2 seconds and has heard nothing for this long is not showing current numbers. */
export const USAGE_OLD_MS = 15_000;

/** Every billed token: input, output, and cache reads and writes. Reasoning is already in output. */
export function totalTokens(tokens: UsageTokens): number {
  return tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
}

/** Dollars at a precision that suits the amount: "$3,442", "$443.73", "$0.13", "under $0.01". */
export function formatUsd(usd: number): string {
  if (usd === 0) return "$0";
  if (usd < 0.01) return "under $0.01";
  if (usd >= 1_000) return `$${Math.round(usd).toLocaleString("en-US")}`;
  return `$${usd.toFixed(2)}`;
}

export type ChartBar = {
  key: string;
  /** "Nov 21", or "Nov 15 – Nov 21" for a week. */
  label: string;
  tokens: number;
  costUsd: number;
  providers: UsageDay["providers"];
};

/** Past this many days the chart shows weeks, so each bar stays wide enough to point at. */
export const WEEKLY_AFTER_DAYS = 92;

/** The chart's bars: one per day, or one per 7 days ending on the last day for long ranges. */
export function chartBars(days: readonly UsageDay[]): ChartBar[] {
  if (days.length <= WEEKLY_AFTER_DAYS || days.some((day) => isHour(day.date))) {
    return days.map((day) => ({ key: day.date, label: shortDate(day.date), ...pick(day) }));
  }
  const bars: ChartBar[] = [];
  for (let end = days.length; end > 0; end -= 7) {
    const week = days.slice(Math.max(0, end - 7), end);
    const first = week[0];
    const last = week.at(-1);
    if (!first || !last) continue;
    const providers = new Map<string, { tokens: number; costUsd: number }>();
    for (const day of week) {
      for (const slice of day.providers) {
        const held = providers.get(slice.provider) ?? { tokens: 0, costUsd: 0 };
        held.tokens += slice.tokens;
        held.costUsd += slice.costUsd;
        providers.set(slice.provider, held);
      }
    }
    bars.unshift({
      key: first.date,
      label: `${shortDate(first.date)} – ${shortDate(last.date)}`,
      tokens: week.reduce((sum, day) => sum + day.tokens, 0),
      costUsd: week.reduce((sum, day) => sum + day.costUsd, 0),
      providers: [...providers].map(([provider, slice]) => ({
        provider: provider as UsageDay["providers"][number]["provider"],
        ...slice,
      })),
    });
  }
  return bars;
}

function pick(day: UsageDay) {
  return { tokens: day.tokens, costUsd: day.costUsd, providers: day.providers };
}

function isHour(key: string): boolean {
  return key.length > 10;
}

/**
 * "Nov 21" for a YYYY-MM-DD day, or "Nov 21, 2 PM" for a YYYY-MM-DDTHH hour, read as calendar time so no time zone
 * moves it.
 */
export function shortDate(day: string): string {
  if (isHour(day)) {
    const [date = "", hour = "0"] = day.split("T");
    const [year, month, dayOfMonth] = date.split("-").map(Number);
    return new Intl.DateTimeFormat("en-US", {
      month: "short",
      day: "numeric",
      hour: "numeric",
      timeZone: "UTC",
    }).format(Date.UTC(year ?? 1970, (month ?? 1) - 1, dayOfMonth ?? 1, Number(hour)));
  }
  const [year, month, date] = day.split("-").map(Number);
  return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" }).format(
    Date.UTC(year ?? 1970, (month ?? 1) - 1, date ?? 1),
  );
}
