import {
  type RuntimeProjection,
  USAGE_AGENTS,
  USAGE_LOG_PROVIDERS,
  USUAL_LOGIN_ACCOUNT_ID,
  type UsageAccountRow,
  type UsageAgent,
  type UsageFolder,
  type UsageLogProvider,
  type UsageModelPrice,
  type UsageModelRow,
  type UsagePrices,
  type UsageProviderRow,
  type UsageRange,
  type UsageReport,
  type UsageSettings,
  usageFolderKey,
} from "@zli-v2/contracts";

import { useCallback, useEffect, useId, useState } from "react";

import { accountLabel, USUAL_LOGIN_LABEL, useAccounts } from "../accounts/accounts.js";
import { providerDisplayName } from "../agent/providers.js";
import { limitKey, useKnownPlanLimits } from "../limits/limits.js";
import { PlansLeft } from "../limits/PlansLeft.js";
import { useRuntime } from "../runtime/RuntimeProvider.js";
import { Button } from "../ui/Button.js";
import { Dialog } from "../ui/Dialog.js";
import { Field, Select } from "../ui/Field.js";
import { ProviderMark } from "../ui/ProviderMark.js";
import { Segmented } from "../ui/Segmented.js";
import { Switch } from "../ui/Switch.js";
import { UsageNow } from "../usage/UsageNow.js";
import { formatTokens } from "../usage/usage.js";
import {
  type ChartBar,
  chartBars,
  formatUsd,
  readUsageSettings,
  saveUsageSettings,
  shortDate,
  totalTokens,
  USAGE_RANGE_OPTIONS,
  useUsageReport,
  WEEKLY_AFTER_DAYS,
} from "../usage/usageReport.js";
import { SettingsGroup, SettingsPageHeader, SettingsRow, SettingsSkeleton } from "./SettingsLayout.js";
import "./usageReport.css";

type Metric = "cost" | "tokens";
type Providers = RuntimeProjection["providers"] | undefined;

const METRICS: readonly { value: Metric; label: string }[] = [
  { value: "cost", label: "Cost" },
  { value: "tokens", label: "Tokens" },
];

type SettingsState =
  | { status: "loading" }
  | { status: "ready"; settings: UsageSettings }
  | { status: "error"; message: string };

/** Tokens and cost from the agents' own session logs, by day, agent, and model. */
export function UsageSection({ projection }: { projection: RuntimeProjection | undefined }) {
  const [range, setRange] = useState<UsageRange>("30d");
  const [metric, setMetric] = useState<Metric>("cost");
  const { state, reload } = useUsageReport(range);
  const { dispatch } = useRuntime();
  const [settingsState, setSettingsState] = useState<SettingsState>({ status: "loading" });
  const [editing, setEditing] = useState<UsageModelRow | undefined>(undefined);
  const report = state.report;
  const providers = projection?.providers;
  const settings = settingsState.status === "ready" ? settingsState.settings : undefined;

  useEffect(() => {
    let live = true;
    readUsageSettings(dispatch).then(
      (loaded) => {
        if (live) setSettingsState({ status: "ready", settings: loaded });
      },
      (error: unknown) => {
        if (live)
          setSettingsState({ status: "error", message: error instanceof Error ? error.message : String(error) });
      },
    );
    return () => {
      live = false;
    };
  }, [dispatch]);

  /** Saves the settings, then reads the report again so it reflects them. Throws when the save fails. */
  const save = useCallback(
    async (next: UsageSettings) => {
      const saved = await saveUsageSettings(dispatch, next);
      setSettingsState({ status: "ready", settings: saved });
      reload();
    },
    [dispatch, reload],
  );

  return (
    <>
      <SettingsPageHeader title="Usage">
        Tokens and cost from the agents' own session logs on this computer, updated while this page is open. Cost is
        what the same tokens would cost through each model's API. Use on a subscription is already paid for by the plan.
      </SettingsPageHeader>
      {report ? <UsageNow report={report} /> : null}
      <PlansLeft providers={providers} />
      <div className="usage-report-controls">
        <Segmented<UsageRange> label="Range" value={range} options={USAGE_RANGE_OPTIONS} onChange={setRange} />
        <Segmented<Metric> label="Show" value={metric} options={METRICS} onChange={setMetric} />
      </div>
      {state.status === "error" ? (
        <div className="usage-report-error" role="alert">
          <p>{state.message}</p>
          <Button size="sm" onClick={reload}>
            Try again
          </Button>
        </div>
      ) : null}
      {!report ? (
        state.status === "loading" ? (
          <UsageSkeleton />
        ) : null
      ) : report.totals.requests === 0 ? (
        <p className="settings-empty">
          {range === "all"
            ? "No agent use found yet. If an agent keeps its logs somewhere else, add the folder under Logs read."
            : report.historyFrom
              ? `No agent use in this range. Saved history starts ${shortDate(report.historyFrom)}.`
              : "No agent use in this range."}
        </p>
      ) : (
        // Dimmed only while another range loads; the reads that keep the page live change nothing but numbers.
        <div className="usage-report" aria-busy={state.status === "loading"}>
          <Totals report={report} metric={metric} />
          <DailyChart report={report} metric={metric} />
          <ProviderTable rows={report.providers} providers={providers} />
          <AccountTable rows={report.accounts ?? []} providers={providers} />
          <ModelTable
            rows={report.models}
            providers={providers}
            prices={report.prices}
            canEdit={settings !== undefined}
            onEdit={setEditing}
          />
        </div>
      )}
      <LogSources report={report} settingsState={settingsState} providers={providers} onSave={save} />
      {editing && settings ? (
        <ModelPriceDialog
          row={editing}
          settings={settings}
          models={report?.models ?? []}
          onSave={save}
          onClose={() => setEditing(undefined)}
        />
      ) : null}
    </>
  );
}

const SKELETON_LEGEND = ["46%", "34%", "24%"] as const;
const SKELETON_TOTALS = ["cost", "tokens", "input", "output", "cache-read", "cache-write"] as const;
const SKELETON_BARS = [26, 48, 34, 68, 42, 82, 56, 30, 74, 60, 44, 90, 52, 38] as const;
const SKELETON_ROWS = ["34%", "26%", "30%"] as const;

/** Placeholder matching Totals, DailyChart, and the first table while session logs are being read. */
function UsageSkeleton() {
  return (
    <div className="usage-report usage-skeleton" role="status" aria-busy="true" aria-label="Reading session logs">
      <span className="sr-only">Reading session logs…</span>
      <section className="usage-report-section" aria-hidden="true">
        <div className="usage-card">
          <span className="skeleton usage-skel-big" />
          <span className="skeleton usage-skel-stack" />
          <ul className="usage-card-legend">
            {SKELETON_LEGEND.map((width) => (
              <li key={width}>
                <span className="skeleton usage-skel-dot" />
                <span className="skeleton usage-skel-line" style={{ width }} />
                <span className="skeleton usage-skel-pct" />
                <span className="skeleton usage-skel-val" />
              </li>
            ))}
          </ul>
        </div>
        <div className="usage-report-totals">
          {SKELETON_TOTALS.map((key) => (
            <div key={key} className="usage-report-total">
              <span className="skeleton usage-skel-label" />
              <span className="skeleton usage-skel-stat" />
            </div>
          ))}
        </div>
      </section>
      <section className="settings-group" aria-hidden="true">
        <div className="settings-group-head">
          <span className="skeleton usage-skel-head" />
        </div>
        <div className="settings-group-body">
          <div className="usage-chart">
            <div className="usage-chart-scale">
              <span className="skeleton usage-skel-tick" />
              <span className="skeleton usage-skel-tick" />
            </div>
            <div className="usage-chart-plot">
              <div className="usage-chart-bars">
                {SKELETON_BARS.map((height) => (
                  <span key={height} className="usage-chart-bar">
                    <span className="skeleton usage-skel-bar" style={{ height: `${height}%` }} />
                  </span>
                ))}
              </div>
              <div className="usage-chart-axis">
                <span className="skeleton usage-skel-axis" />
                <span className="skeleton usage-skel-axis" />
              </div>
            </div>
          </div>
        </div>
      </section>
      <section className="settings-group" aria-hidden="true">
        <div className="settings-group-head">
          <span className="skeleton usage-skel-head is-short" />
        </div>
        <div className="settings-group-body">
          <div className="usage-report-scroll">
            {SKELETON_ROWS.map((width) => (
              <div key={width} className="usage-skel-row">
                <span className="skeleton usage-skel-name" style={{ width }} />
                <span className="skeleton usage-skel-cell" />
                <span className="skeleton usage-skel-cell" />
                <span className="skeleton usage-skel-cell" />
              </div>
            ))}
          </div>
        </div>
      </section>
    </div>
  );
}

/** The colors of the model shares, in order; anything past them is gathered as Other. */
const SHARE_COLORS = ["var(--zli-working)", "var(--zli-amber)", "var(--zli-blue)", "var(--zli-green)"] as const;

type Share = { key: string; label: string; value: number; color: string };

/** The models by their part of the metric, largest first, with the tail folded into one Other share. */
function modelShares(rows: readonly UsageModelRow[], metric: Metric): Share[] {
  const valued = rows
    .map((row) => ({
      key: `${row.provider}:${row.model}`,
      label: row.model,
      value: metric === "cost" ? row.costUsd : totalTokens(row.tokens),
    }))
    .filter((row) => row.value > 0)
    .sort((left, right) => right.value - left.value);
  const shares: Share[] = valued
    .slice(0, SHARE_COLORS.length)
    .map((row, index) => ({ ...row, color: SHARE_COLORS[index] ?? "var(--zli-dim)" }));
  const rest = valued.slice(SHARE_COLORS.length).reduce((sum, row) => sum + row.value, 0);
  if (rest > 0) shares.push({ key: "other", label: "Other", value: rest, color: "var(--zli-dim)" });
  return shares;
}

function percent(value: number, total: number): string {
  return total > 0 ? `${Math.round((value / total) * 100)}%` : "0%";
}

function plural(count: number, one: string, many: string): string {
  return `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;
}

function Totals({ report, metric }: { report: UsageReport; metric: Metric }) {
  const { tokens, costUsd, unpricedTokens, premiumUsd, cacheSavingsUsd, reportedUsd } = report.totals;
  const shares = modelShares(report.models, metric);
  const whole = shares.reduce((sum, share) => sum + share.value, 0);
  const headline = metric === "cost" ? formatUsd(costUsd) : formatTokens(totalTokens(tokens));
  const items: { label: string; value: string }[] = [
    { label: "Cost", value: formatUsd(costUsd) },
    { label: "Tokens", value: formatTokens(totalTokens(tokens)) },
    { label: "Input", value: formatTokens(tokens.input) },
    { label: "Output", value: formatTokens(tokens.output) },
    { label: "Cache read", value: formatTokens(tokens.cacheRead) },
    { label: "Cache write", value: formatTokens(tokens.cacheWrite) },
  ];
  const oneHour = tokens.cacheWrite1h ?? 0;
  if (oneHour > 0) {
    // Split only when both kinds exist to tell apart, since each has its own price.
    items.pop();
    items.push({ label: "Cache write, 5 min", value: formatTokens(tokens.cacheWrite - oneHour) });
    items.push({ label: "Cache write, 1 hour", value: formatTokens(oneHour) });
  }
  if (tokens.reasoning > 0) items.push({ label: "Thinking, in output", value: formatTokens(tokens.reasoning) });
  if (premiumUsd > 0) items.push({ label: "Fast mode extra", value: formatUsd(premiumUsd) });
  if (cacheSavingsUsd > 0) items.push({ label: "Saved by cache", value: formatUsd(cacheSavingsUsd) });
  // Say where saved history starts when the range reaches back further than it, so empty early days make sense.
  const historyNote =
    report.historyFrom && (report.range === "all" || (report.from !== undefined && report.historyFrom > report.from))
      ? `Saved history on this computer starts ${shortDate(report.historyFrom)}.`
      : undefined;
  return (
    <section className="usage-report-section" aria-label="Totals">
      <div className="usage-card">
        <p className="usage-card-big">
          {headline} <small>{metric === "cost" ? "estimated at API prices" : "tokens"}</small>
        </p>
        {whole > 0 ? (
          <>
            <div className="usage-card-stack" aria-hidden="true">
              {shares.map((share) => (
                <i key={share.key} style={{ flexGrow: share.value, background: share.color }} />
              ))}
            </div>
            <ul className="usage-card-legend" aria-label="By model">
              {shares.map((share) => (
                <li key={share.key}>
                  <i style={{ background: share.color }} />
                  <span className="usage-card-legend-name">{share.label}</span>
                  <span className="usage-card-legend-num">{percent(share.value, whole)}</span>
                  <span className="usage-card-legend-num is-dim">{formatValue(share.value, metric)}</span>
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </div>
      <dl className="usage-report-totals">
        {items.map((item) => (
          <div key={item.label} className="usage-report-total">
            <dt>{item.label}</dt>
            <dd>{item.value}</dd>
          </div>
        ))}
      </dl>
      {unpricedTokens > 0 ? (
        <p className="usage-report-note">
          Cost leaves out {formatTokens(unpricedTokens)} tokens from models without a known price.
        </p>
      ) : null}
      {premiumUsd > 0 ? (
        <p className="usage-report-note">
          Fast mode extra is the part of the cost that fast mode or the priority tier added over the standard price.
        </p>
      ) : null}
      {reportedUsd > 0 ? (
        <p className="usage-report-note">
          {formatUsd(reportedUsd)} of the cost is the figure the agents wrote in their own logs, used as is.
        </p>
      ) : null}
      {report.savedFiles > 0 ? (
        <p className="usage-report-note">
          Includes use from {plural(report.savedFiles, "log file", "log files")} that the agents have since deleted.
        </p>
      ) : null}
      {historyNote ? <p className="usage-report-note">{historyNote}</p> : null}
    </section>
  );
}

function barValue(bar: ChartBar, metric: Metric): number {
  return metric === "cost" ? bar.costUsd : bar.tokens;
}

function formatValue(value: number, metric: Metric): string {
  return metric === "cost" ? formatUsd(value) : formatTokens(value);
}

function DailyChart({ report, metric }: { report: UsageReport; metric: Metric }) {
  const bars = chartBars(report.days);
  const hourly = report.resolution === "hour";
  const weekly = !hourly && report.days.length > WEEKLY_AFTER_DAYS;
  const [pointed, setPointed] = useState<string | undefined>(undefined);
  const max = Math.max(0, ...bars.map((bar) => barValue(bar, metric)));
  const shown = bars.find((bar) => bar.key === pointed) ?? bars.at(-1);
  const title = `${hourly ? "Hourly" : weekly ? "Weekly" : "Daily"} ${metric === "cost" ? "cost" : "tokens"}`;

  return (
    <SettingsGroup title={title} bare>
      <div className="usage-chart">
        <div className="usage-chart-scale" aria-hidden="true">
          <span>{formatValue(max, metric)}</span>
          <span>{formatValue(0, metric)}</span>
        </div>
        <div className="usage-chart-plot">
          {/* biome-ignore lint/a11y/noStaticElementInteractions: pointing only previews a bar; the tables hold every number. */}
          <div className="usage-chart-bars" onMouseLeave={() => setPointed(undefined)}>
            {bars.map((bar) => {
              const value = barValue(bar, metric);
              const height = max > 0 ? (value / max) * 100 : 0;
              return (
                <button
                  key={bar.key}
                  type="button"
                  className={`usage-chart-bar${bar.key === shown?.key ? " is-shown" : ""}`}
                  aria-label={`${bar.label}: ${formatValue(value, metric)}`}
                  onMouseEnter={() => setPointed(bar.key)}
                  onFocus={() => setPointed(bar.key)}
                  onClick={() => setPointed(bar.key)}
                >
                  <span className="usage-chart-fill" style={{ height: value > 0 ? `max(2px, ${height}%)` : 0 }} />
                </button>
              );
            })}
          </div>
          <div className="usage-chart-axis" aria-hidden="true">
            <span>{bars[0]?.label}</span>
            <span>{bars.at(-1)?.label}</span>
          </div>
        </div>
      </div>
      {shown ? <BarDetail bar={shown} metric={metric} /> : null}
    </SettingsGroup>
  );
}

function BarDetail({ bar, metric }: { bar: ChartBar; metric: Metric }) {
  const slices = [...bar.providers].sort((left, right) =>
    metric === "cost" ? right.costUsd - left.costUsd : right.tokens - left.tokens,
  );
  return (
    <p className="usage-chart-detail" aria-live="polite">
      <span className="usage-chart-detail-date">{bar.label}</span>
      <span>
        {formatUsd(bar.costUsd)} · {formatTokens(bar.tokens)} tokens
      </span>
      {slices.length > 1
        ? slices.map((slice) => (
            <span key={slice.provider} className="usage-chart-detail-slice">
              <ProviderMark provider={slice.provider} size={12} />
              {formatValue(metric === "cost" ? slice.costUsd : slice.tokens, metric)}
            </span>
          ))
        : null}
    </p>
  );
}

function ProviderTable({ rows, providers }: { rows: readonly UsageProviderRow[]; providers: Providers }) {
  return (
    <SettingsGroup title="By agent" bare>
      <div className="usage-report-scroll">
        <table className="usage-report-table">
          <thead>
            <tr>
              <th scope="col">Agent</th>
              <th scope="col">Requests</th>
              <th scope="col">Tokens</th>
              <th scope="col">Cost</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.provider}>
                <th scope="row">
                  <span className="usage-report-name">
                    <ProviderMark provider={row.provider} size={14} />
                    <span>{providerDisplayName(row.provider, providers)}</span>
                  </span>
                </th>
                <td>{row.requests.toLocaleString("en-US")}</td>
                <td>{formatTokens(totalTokens(row.tokens))}</td>
                <td>
                  {formatUsd(row.costUsd)}
                  {row.unpricedTokens > 0 ? <span className="usage-report-partial"> + unknown</span> : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </SettingsGroup>
  );
}

const BILLING_LABEL: Record<NonNullable<UsageAccountRow["billing"]>, string> = {
  plan: "On a plan, not billed per token",
  key: "API key, billed per token",
  endpoint: "Custom endpoint, billing unknown to ZLI",
};

/** The last part of a folder path, which tells two homes of one agent apart. */
function folderName(dir: string): string {
  return dir.split(/[\\/]/u).filter(Boolean).at(-1) ?? dir;
}

/** Use by login: a saved account, the usual login, or another home of the agent, and how each is paid for. */
function AccountTable({ rows, providers }: { rows: readonly UsageAccountRow[]; providers: Providers }) {
  const { accounts } = useAccounts();
  const readings = useKnownPlanLimits();
  if (rows.length === 0) return null;
  return (
    <SettingsGroup title="By account" bare>
      <div className="usage-report-scroll">
        <table className="usage-report-table">
          <thead>
            <tr>
              <th scope="col">Account</th>
              <th scope="col">Requests</th>
              <th scope="col">Tokens</th>
              <th scope="col">Cost at API prices</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const saved = accountLabel(accounts, row.accountId);
              const login = row.accountId ?? (row.origin === "default" ? USUAL_LOGIN_ACCOUNT_ID : undefined);
              const reading = readings.find(
                (candidate) =>
                  limitKey(candidate.provider, candidate.accountId) === limitKey(row.provider, login ?? ""),
              );
              const kind = accounts.find((account) => account.id === row.accountId)?.kind;
              // A login with limit windows is on a plan, whatever its logs leave unsaid.
              const billing =
                row.billing ??
                (kind === "api-key" ? "key" : login && reading && reading.windows.length > 0 ? "plan" : undefined);
              const name =
                saved ??
                (row.origin === "default"
                  ? USUAL_LOGIN_LABEL
                  : row.dir
                    ? folderName(row.dir)
                    : "Folder no longer read");
              return (
                <tr key={`${row.provider}:${row.dir ?? ""}`}>
                  <th scope="row">
                    <span className="usage-report-name" title={row.dir}>
                      <ProviderMark provider={row.provider} size={14} />
                      <span className="usage-report-model">
                        {providerDisplayName(row.provider, providers)}, {name}
                      </span>
                    </span>
                    {billing ? <span className="usage-report-mapped">{BILLING_LABEL[billing]}</span> : null}
                  </th>
                  <td>{row.requests.toLocaleString("en-US")}</td>
                  <td>{formatTokens(totalTokens(row.tokens))}</td>
                  <td>
                    {formatUsd(row.costUsd)}
                    {row.unpricedTokens > 0 ? <span className="usage-report-partial"> + unknown</span> : null}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </SettingsGroup>
  );
}

/** "Dec 10" for an ISO time, in the reader's own zone. */
function fetchedDay(iso: string | undefined): string | undefined {
  if (!iso) return undefined;
  const at = Date.parse(iso);
  return Number.isNaN(at) ? undefined : new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" }).format(at);
}

function priceSourceNote(prices: UsagePrices): string {
  const day = fetchedDay(prices.fetchedAt);
  if (prices.source === "live") return `Prices come from LiteLLM's public price list, fetched ${day ?? "today"}.`;
  if (prices.source === "saved")
    return `Prices come from LiteLLM's price list fetched ${day ?? "earlier"}. A newer list could not be fetched.`;
  return "Prices come from ZLI's own list, because LiteLLM's price list has not been fetched yet.";
}

function ModelTable({
  rows,
  providers,
  prices,
  canEdit,
  onEdit,
}: {
  rows: readonly UsageModelRow[];
  providers: Providers;
  prices: UsagePrices;
  canEdit: boolean;
  onEdit(row: UsageModelRow): void;
}) {
  return (
    <SettingsGroup title="By model" bare>
      <div className="usage-report-scroll">
        <table className="usage-report-table">
          <thead>
            <tr>
              <th scope="col">Model</th>
              <th scope="col">Input</th>
              <th scope="col">Output</th>
              <th scope="col">Cache read</th>
              <th scope="col">Cache write</th>
              <th scope="col">Cost</th>
              {canEdit ? (
                <th scope="col">
                  <span className="sr-only">Price</span>
                </th>
              ) : null}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={`${row.provider}:${row.model}`}>
                <th scope="row">
                  <span className="usage-report-name" title={providerDisplayName(row.provider, providers)}>
                    <ProviderMark provider={row.provider} size={14} />
                    <span className="usage-report-model">{row.model}</span>
                  </span>
                  {row.mappedFrom.length > 0 ? (
                    <span className="usage-report-mapped" title={row.mappedFrom.join(", ")}>
                      Includes {row.mappedFrom.join(", ")}
                    </span>
                  ) : null}
                </th>
                <td>{formatTokens(row.tokens.input)}</td>
                <td>{formatTokens(row.tokens.output)}</td>
                <td>{formatTokens(row.tokens.cacheRead)}</td>
                <td>{formatTokens(row.tokens.cacheWrite)}</td>
                <td className={row.priced ? undefined : "is-unknown"}>
                  {row.priced ? formatUsd(row.costUsd) : "Unknown"}
                  {row.customPrice ? <span className="usage-report-partial"> your price</span> : null}
                </td>
                {canEdit ? (
                  <td className="usage-report-action">
                    <Button
                      size="xs"
                      variant={row.priced ? "ghost" : "secondary"}
                      aria-label={`${row.priced ? "Edit price for" : "Set price for"} ${row.model}`}
                      onClick={() => onEdit(row)}
                    >
                      {row.priced ? "Edit" : "Set price"}
                    </Button>
                  </td>
                ) : null}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.some((row) => !row.priced) ? (
        <p className="usage-report-note">
          Unknown means no price is listed for that model. Its tokens still count, and Set price gives it one.
        </p>
      ) : null}
      <p className="usage-report-note">{priceSourceNote(prices)}</p>
    </SettingsGroup>
  );
}

type PriceDraft = { input: string; output: string; cacheRead: string; cacheWrite: string };
type EditMode = "price" | "alias";

const EDIT_MODES: readonly { value: EditMode; label: string }[] = [
  { value: "price", label: "Set price" },
  { value: "alias", label: "Count as another model" },
];

function priceText(value: number | undefined): string {
  return value === undefined ? "" : String(value);
}

/** A dollars-per-million field: empty is undefined, anything else must be a number from 0 up. */
function readPrice(text: string): number | undefined | "bad" {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const value = Number(trimmed);
  return Number.isFinite(value) && value >= 0 && value <= 100_000 ? value : "bad";
}

/** Sets a model's own price, or counts its tokens under another model's name. */
function ModelPriceDialog({
  row,
  settings,
  models,
  onSave,
  onClose,
}: {
  row: UsageModelRow;
  settings: UsageSettings;
  models: readonly UsageModelRow[];
  onSave(settings: UsageSettings): Promise<void>;
  onClose(): void;
}) {
  const model = row.model;
  const existing: UsageModelPrice | undefined = settings.prices[model];
  const existingAlias = settings.aliases[model];
  const listId = useId();
  const [mode, setMode] = useState<EditMode>(existingAlias ? "alias" : "price");
  const [draft, setDraft] = useState<PriceDraft>({
    input: priceText(existing?.input),
    output: priceText(existing?.output),
    cacheRead: priceText(existing?.cacheRead),
    cacheWrite: priceText(existing?.cacheWrite),
  });
  const [target, setTarget] = useState(existingAlias ?? "");
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const others = [...new Set(models.map((other) => other.model))].filter((name) => name !== model).sort();

  const commit = async (next: UsageSettings) => {
    setBusy(true);
    setError(undefined);
    try {
      await onSave(next);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The setting could not be saved.");
      setBusy(false);
    }
  };

  const without = (record: Readonly<Record<string, unknown>>) =>
    Object.fromEntries(Object.entries(record).filter(([name]) => name !== model));

  const submit = () => {
    if (mode === "alias") {
      const name = target.trim();
      if (!name) return setError("Name the model to count these tokens as.");
      if (name === model) return setError("Pick a model other than this one.");
      void commit({
        ...settings,
        prices: without(settings.prices) as UsageSettings["prices"],
        aliases: { ...settings.aliases, [model]: name },
      });
      return;
    }
    const input = readPrice(draft.input);
    const output = readPrice(draft.output);
    const cacheRead = readPrice(draft.cacheRead);
    const cacheWrite = readPrice(draft.cacheWrite);
    if ([input, output, cacheRead, cacheWrite].includes("bad"))
      return setError("Prices are dollars per million tokens, as numbers from 0 up.");
    if (input === undefined || output === undefined) return setError("Input and output prices are needed.");
    const price: UsageModelPrice = {
      input: input as number,
      output: output as number,
      ...(typeof cacheRead === "number" ? { cacheRead } : {}),
      ...(typeof cacheWrite === "number" ? { cacheWrite } : {}),
    };
    void commit({
      ...settings,
      prices: { ...settings.prices, [model]: price },
      aliases: without(settings.aliases) as UsageSettings["aliases"],
    });
  };

  const removable = existing !== undefined || existingAlias !== undefined;
  const field = (key: keyof PriceDraft, label: string, hint?: string) => (
    <Field label={label} hint={hint}>
      <input
        className="input input-sm is-mono"
        inputMode="decimal"
        value={draft[key]}
        placeholder={key === "input" || key === "output" ? "0.00" : "Same as input"}
        onChange={(event) => setDraft((current) => ({ ...current, [key]: event.target.value }))}
      />
    </Field>
  );

  return (
    <Dialog
      label={`Price for ${model}`}
      title={model}
      subtitle="Your setting replaces the listed price on this computer."
      size="sm"
      stacked
      onClose={onClose}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <div className="dialog-body usage-price-body">
          <Segmented<EditMode> label="What to change" value={mode} options={EDIT_MODES} onChange={setMode} />
          {mode === "price" ? (
            <div className="usage-price-grid">
              {field("input", "Input, $ per million")}
              {field("output", "Output, $ per million")}
              {field("cacheRead", "Cache read, $ per million")}
              {field("cacheWrite", "Cache write, $ per million")}
            </div>
          ) : (
            <Field
              label="Count as"
              hint="Use this for a preview or renamed model id. Its tokens join that model's row and use its price."
            >
              <input
                className="input input-sm is-mono"
                list={listId}
                value={target}
                spellCheck={false}
                placeholder="claude-opus-5-5"
                onChange={(event) => setTarget(event.target.value)}
              />
            </Field>
          )}
          <datalist id={listId}>
            {others.map((name) => (
              <option key={name} value={name} />
            ))}
          </datalist>
          {error ? (
            <p className="inline-error usage-price-error" role="alert">
              {error}
            </p>
          ) : null}
        </div>
        <div className="dialog-footer">
          {removable ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() =>
                void commit({
                  ...settings,
                  prices: without(settings.prices) as UsageSettings["prices"],
                  aliases: without(settings.aliases) as UsageSettings["aliases"],
                })
              }
            >
              Use listed price
            </Button>
          ) : null}
          <span className="usage-price-spacer" />
          <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" size="sm" variant="primary" loading={busy}>
            Save
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

type HistoryChoice = "30" | "90" | "365" | "unlimited";

const HISTORY_OPTIONS: readonly { value: HistoryChoice; label: string }[] = [
  { value: "30", label: "30 days" },
  { value: "90", label: "90 days" },
  { value: "365", label: "1 year" },
  { value: "unlimited", label: "Forever" },
];

function historyChoice(days: UsageSettings["historyDays"]): HistoryChoice {
  if (days === "unlimited") return "unlimited";
  return HISTORY_OPTIONS.find((option) => option.value === String(days))?.value ?? "unlimited";
}

const ORIGIN_LABEL: Record<UsageFolder["origin"], string> = {
  default: "usual folder",
  account: "saved account",
  detected: "found by ZLI",
  custom: "added by you",
};

function isLogProvider(agent: UsageAgent): agent is UsageLogProvider {
  return USAGE_LOG_PROVIDERS.some((known) => known === agent);
}

/** Which agents and folders are read, folders the person adds, and how long use from deleted logs is kept. */
function LogSources({
  report,
  settingsState,
  providers,
  onSave,
}: {
  report: UsageReport | undefined;
  settingsState: SettingsState;
  providers: Providers;
  onSave(settings: UsageSettings): Promise<void>;
}) {
  const [provider, setProvider] = useState<UsageLogProvider>("claude-code");
  const [dir, setDir] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const dirId = useId();

  if (settingsState.status === "loading") {
    return (
      <SettingsGroup title="Logs read">
        <SettingsSkeleton label="Loading usage settings…" surface="inline" count={3} />
      </SettingsGroup>
    );
  }
  if (settingsState.status === "error") {
    return (
      <SettingsGroup title="Logs read">
        <p className="inline-error" role="alert">
          Usage settings could not be read: {settingsState.message}
        </p>
      </SettingsGroup>
    );
  }
  const settings = settingsState.settings;
  const excluded = new Set<UsageAgent>([...settings.excludedProviders, ...(settings.excludedAgents ?? [])]);
  const folders: readonly UsageFolder[] =
    report?.folders ?? (report?.sources ?? []).map((source) => ({ ...source, on: true }));
  const foldersOf = (agent: UsageAgent) => folders.filter((folder) => folder.provider === agent);
  const listed = USAGE_AGENTS.filter((agent) => excluded.has(agent) || foldersOf(agent).length > 0);
  const unused = USAGE_AGENTS.filter((agent) => !listed.includes(agent));

  const apply = async (next: UsageSettings) => {
    setBusy(true);
    setError(undefined);
    try {
      await onSave(next);
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The setting could not be saved.");
      return false;
    } finally {
      setBusy(false);
    }
  };

  const toggle = (name: UsageAgent, include: boolean) => {
    const without = <Agent extends UsageAgent>(agents: readonly Agent[]) => agents.filter((other) => other !== name);
    void apply(
      isLogProvider(name)
        ? {
            ...settings,
            excludedProviders: include
              ? without(settings.excludedProviders)
              : [...without(settings.excludedProviders), name],
          }
        : {
            ...settings,
            excludedAgents: include
              ? without(settings.excludedAgents ?? [])
              : [...without(settings.excludedAgents ?? []), name],
          },
    );
  };

  const toggleFolder = (folder: UsageFolder, include: boolean) => {
    const key = usageFolderKey(folder);
    const others = (settings.offFolders ?? []).filter((other) => other !== key);
    void apply({ ...settings, offFolders: include ? others : [...others, key] });
  };

  const addFolder = async () => {
    const path = dir.trim();
    if (!path) return setError("Enter the folder that holds the agent's session logs.");
    if (settings.extraDirs.some((extra) => extra.provider === provider && extra.dir === path))
      return setError("That folder is already read for this agent.");
    if (await apply({ ...settings, extraDirs: [...settings.extraDirs, { provider, dir: path }] })) setDir("");
  };

  const removeFolder = (index: number) =>
    void apply({ ...settings, extraDirs: settings.extraDirs.filter((_, at) => at !== index) });

  return (
    <SettingsGroup
      title="Logs read"
      description="ZLI looks in each agent's usual folder, in saved accounts, and in other Claude Code and Codex homes in your home folder. Turn an agent or a folder off to leave its use out."
    >
      {listed.map((name) => {
        const label = providerDisplayName(name, providers);
        const rows = foldersOf(name);
        const description = excluded.has(name) ? (
          "Left out. Its logs are not read, and its saved use is not counted."
        ) : (
          <span className="usage-source-list">
            {rows.map((folder) => (
              <span key={folder.dir} className="usage-source">
                <span className="usage-source-copy">
                  <span className="usage-source-dir">{folder.dir}</span>
                  <span className="usage-source-meta">
                    {folder.on ? `${plural(folder.files, "file", "files")}, ` : "Left out, "}
                    {ORIGIN_LABEL[folder.origin]}
                    {folder.partialFiles
                      ? `. ${plural(folder.partialFiles, "session counts", "sessions count")} only the tokens on your own API keys`
                      : ""}
                  </span>
                </span>
                {rows.length > 1 || !folder.on ? (
                  <Switch
                    compact
                    label={folder.on ? "Count this folder" : "Folder left out"}
                    ariaLabel={`Count ${folder.dir}`}
                    checked={folder.on}
                    disabled={busy}
                    onChange={(include) => toggleFolder(folder, include)}
                  />
                ) : null}
              </span>
            ))}
          </span>
        );
        return (
          <SettingsRow key={name} label={label} description={description}>
            <Switch
              compact
              label={`Count ${label}`}
              checked={!excluded.has(name)}
              disabled={busy}
              onChange={(include) => toggle(name, include)}
            />
          </SettingsRow>
        );
      })}
      {report && unused.length > 0 ? (
        <SettingsRow
          label="No logs found"
          description={`${unused.map((name) => providerDisplayName(name, providers)).join(", ")}. Their use shows here once they write logs on this computer.`}
        >
          {null}
        </SettingsRow>
      ) : null}
      <SettingsRow
        label="Cannot be counted"
        description="ZLI knows of no local log with token counts for Cursor or for agents added from the ACP registry, so their use is missing from these totals."
      >
        {null}
      </SettingsRow>
      {settings.extraDirs.map((extra, index) => (
        <SettingsRow
          key={`${extra.provider}:${extra.dir}`}
          label={`Added for ${providerDisplayName(extra.provider, providers)}`}
          description={<span className="usage-source-dir">{extra.dir}</span>}
        >
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => removeFolder(index)}>
            Remove
          </Button>
        </SettingsRow>
      ))}
      <SettingsRow
        label="Add a folder"
        htmlFor={dirId}
        description="The folder the agent writes sessions to, for example ~/work-claude/projects or ~/.codex-work/sessions."
      >
        <form
          className="usage-source-add"
          onSubmit={(event) => {
            event.preventDefault();
            void addFolder();
          }}
        >
          <Select<UsageLogProvider>
            className="input-sm"
            label="Agent"
            value={provider}
            options={USAGE_LOG_PROVIDERS.map((name) => ({ value: name, label: providerDisplayName(name, providers) }))}
            onChange={setProvider}
          />
          <input
            id={dirId}
            className="input input-sm is-mono"
            value={dir}
            spellCheck={false}
            placeholder="Folder path"
            onChange={(event) => setDir(event.target.value)}
          />
          <Button type="submit" size="sm" variant="secondary" disabled={busy}>
            Add
          </Button>
        </form>
      </SettingsRow>
      <SettingsRow
        label="Keep use from deleted logs"
        description="Agents delete old session logs (Claude Code after 30 days by default). ZLI keeps what it read for this long. Chats deleted inside an OpenCode or Goose database that is still there stay counted."
      >
        <Select<HistoryChoice>
          className="input-sm"
          label="Keep use from deleted logs"
          value={historyChoice(settings.historyDays)}
          options={HISTORY_OPTIONS}
          disabled={busy}
          onChange={(choice) =>
            void apply({ ...settings, historyDays: choice === "unlimited" ? "unlimited" : Number(choice) })
          }
        />
      </SettingsRow>
      {error ? (
        <p className="inline-error" role="alert">
          {error}
        </p>
      ) : null}
    </SettingsGroup>
  );
}
