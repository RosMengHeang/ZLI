import type { PlanLimitReading, PlanLimitsResult, PlanLimitWindow, UsageRange, UsageReport } from "@zli-v2/contracts";
import { useCallback, useEffect, useState } from "react";
import { RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useLink, useQuietSnapshot } from "../LinkContext.js";
import {
  formatTokens,
  formatUsd,
  limitTone,
  type Read,
  readLimits,
  readUsage,
  shownReadings,
  totalTokens,
  windowGroups,
  windowLabel,
} from "../lib/usage.js";
import { formatResetIn } from "../lib/usageLimit.js";
import { providerName } from "../lib/views.js";
import { useNavigation } from "../navigation.js";
import { mono, radius, space, type, usePalette } from "../theme.js";
import { Card, EmptyState, Header, Segmented, StatusText } from "../ui/components.js";
import { ProviderMark } from "../ui/ProviderMark.js";
import { ConnectionBanner } from "./ConnectionBanner.js";

type Metric = "cost" | "tokens";

/**
 * The desktop's Usage page on the phone: each plan's limits first, since they decide whether an agent can keep
 * working, then tokens and cost from the agents' session logs on the desktop.
 */
export function UsageScreen() {
  const navigation = useNavigation();
  const link = useLink();
  const snapshot = useQuietSnapshot();
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const online = snapshot.state.kind === "online";
  const [range, setRange] = useState<UsageRange>("30d");
  const [metric, setMetric] = useState<Metric>("cost");
  const [limits, setLimits] = useState<Read<PlanLimitsResult>>();
  const [usage, setUsage] = useState<Read<UsageReport>>();
  const [reading, setReading] = useState(false);

  const load = useCallback(
    async (refresh: boolean) => {
      if (!online) return;
      setReading(true);
      const [nextLimits, nextUsage] = await Promise.all([readLimits(link, refresh), readUsage(link, range)]);
      setLimits(nextLimits);
      setUsage(nextUsage);
      setReading(false);
    },
    [link, online, range],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  const providers = snapshot.projection?.providers;
  const readings = limits?.kind === "loaded" ? shownReadings(limits.value) : [];

  return (
    <View style={[local.screen, { backgroundColor: palette.canvas }]}>
      <Header title="Usage" subtitle={`On ${snapshot.pairing.desktopName}`} onBack={navigation.back} />
      <ConnectionBanner />
      <ScrollView
        contentContainerStyle={[local.content, { paddingBottom: insets.bottom + space.xxl }]}
        refreshControl={
          <RefreshControl
            refreshing={reading}
            onRefresh={() => void load(true)}
            tintColor={palette.muted}
            colors={[palette.accent]}
            progressBackgroundColor={palette.raised}
          />
        }
      >
        <Text accessibilityRole="header" style={[local.heading, { color: palette.muted }]}>
          Plan limits
        </Text>
        {!limits ? (
          <Text style={[local.note, { color: palette.muted }]}>{online ? "Reading your plans…" : "Offline"}</Text>
        ) : limits.kind === "failed" ? (
          <Text style={[local.note, { color: palette.muted }]}>{limits.message}</Text>
        ) : readings.length === 0 ? (
          <Text style={[local.note, { color: palette.muted }]}>
            No plan limits to show. Sign in to an agent on the desktop to see them here.
          </Text>
        ) : (
          readings.map((reading) => (
            <LimitCard
              key={`${reading.provider}:${reading.accountId}`}
              reading={reading}
              name={providerName(reading.provider, providers)}
            />
          ))
        )}

        <Text accessibilityRole="header" style={[local.heading, { color: palette.muted }]}>
          Tokens and cost
        </Text>
        <Segmented<UsageRange>
          label="Range"
          value={range}
          onChange={setRange}
          options={[
            { value: "24h", label: "24h" },
            { value: "7d", label: "7d" },
            { value: "30d", label: "30d" },
            { value: "90d", label: "90d" },
            { value: "all", label: "All" },
          ]}
        />
        {!usage ? (
          <EmptyState busy title="Reading session logs" />
        ) : usage.kind === "failed" ? (
          <Text style={[local.note, { color: palette.muted }]}>{usage.message}</Text>
        ) : usage.value.totals.requests === 0 ? (
          <Text style={[local.note, { color: palette.muted }]}>
            {range === "all" ? "No agent use found on the desktop yet." : "No agent use in this range."}
          </Text>
        ) : (
          <UsageReportView report={usage.value} metric={metric} onMetric={setMetric} providers={providers} />
        )}
        <Text style={[local.footnote, { color: palette.dim }]}>
          Cost uses each model's API price, so on a subscription it shows what the same work would cost through the API.
        </Text>
      </ScrollView>
    </View>
  );
}

function LimitCard({ reading, name }: { reading: PlanLimitReading; name: string }) {
  const palette = usePalette();
  const now = Date.now();
  const groups = windowGroups(reading.windows);
  const freeResets = reading.state === "ok" ? (reading.freeResets?.available ?? 0) : 0;
  return (
    <Card>
      <View style={local.limitHead}>
        <ProviderMark provider={reading.provider} size={20} color={palette.text} />
        <Text style={[local.limitName, { color: palette.text }]} numberOfLines={1}>
          {name}
        </Text>
        {reading.plan ? <StatusText label={reading.plan} tone="neutral" /> : null}
      </View>
      {reading.state !== "ok" && reading.message ? (
        <Text style={[local.note, { color: palette.muted }]}>{reading.message}</Text>
      ) : null}
      {groups.map((group) => (
        <View key={group.title ?? "plan"} style={local.windowGroup}>
          {group.title ? (
            <Text style={[local.poolTitle, { color: palette.text, borderTopColor: palette.separator }]}>
              {group.title}
            </Text>
          ) : null}
          <View style={group.title ? local.pool : local.windowGroup}>
            {group.windows.map((window) => (
              <LimitWindow
                key={`${window.durationMinutes ?? ""}:${window.scope ?? ""}:${window.kind ?? ""}`}
                window={window}
                pool={group.title}
                now={now}
              />
            ))}
          </View>
        </View>
      ))}
      {freeResets > 0 ? (
        <Text style={[local.reset, { color: palette.muted }]}>
          {`${freeResets === 1 ? "1 free reset" : `${freeResets} free resets`}. Use ${freeResets === 1 ? "it" : "them"} in ZLI on your computer, under Settings, Providers.`}
        </Text>
      ) : null}
    </Card>
  );
}

/** One limit's length, how much of it is used, and when it starts over. In a pool the group already names it. */
function LimitWindow({ window, pool, now }: { window: PlanLimitWindow; pool: string | undefined; now: number }) {
  const palette = usePalette();
  const label = windowLabel(pool ? { ...window, scope: undefined } : window);
  const used = Math.round(window.usedPercent);
  const resetIn = formatResetIn(window.resetsAt, now);
  return (
    <View
      style={pool ? local.poolWindow : local.window}
      accessible
      accessibilityLabel={`${pool ? `${pool}, ` : ""}${label}, ${used}% used${resetIn ? `, resets in ${resetIn}` : ""}`}
    >
      <View style={local.windowHead}>
        <Text style={[local.windowLabel, { color: palette.text }]}>{label}</Text>
        <Text style={[local.windowValue, { color: palette.text }]}>{`${used}%`}</Text>
      </View>
      <View style={[local.track, { backgroundColor: palette.well }]}>
        <View
          style={[
            local.fill,
            {
              width: `${Math.max(2, Math.min(100, window.usedPercent))}%`,
              backgroundColor: palette.tones[limitTone(window.usedPercent)].ink,
            },
          ]}
        />
      </View>
      {resetIn ? <Text style={[local.reset, { color: palette.muted }]}>{`Resets in ${resetIn}`}</Text> : null}
    </View>
  );
}

function UsageReportView({
  report,
  metric,
  onMetric,
  providers,
}: {
  report: UsageReport;
  metric: Metric;
  onMetric: (metric: Metric) => void;
  providers: Parameters<typeof providerName>[1];
}) {
  const palette = usePalette();
  const value = (row: { costUsd: number; tokens: number }) => (metric === "cost" ? row.costUsd : row.tokens);
  const format = metric === "cost" ? formatUsd : formatTokens;
  const days = report.days.slice(-30);
  const peak = Math.max(...days.map(value), 0);
  const rows = report.providers.map((row) => ({
    key: row.provider,
    label: providerName(row.provider, providers),
    provider: row.provider,
    amount: metric === "cost" ? row.costUsd : totalTokens(row.tokens),
  }));
  const models = [...report.models]
    .map((row) => ({
      key: `${row.provider}:${row.model}`,
      label: row.model,
      provider: row.provider,
      amount: metric === "cost" ? row.costUsd : totalTokens(row.tokens),
    }))
    .sort((left, right) => right.amount - left.amount)
    .slice(0, 6);
  const total = metric === "cost" ? report.totals.costUsd : totalTokens(report.totals.tokens);

  return (
    <>
      <View style={local.stats}>
        <Stat label="Turns" value={report.totals.requests.toLocaleString("en-US")} />
        <Stat
          label="Input"
          value={formatTokens(
            report.totals.tokens.input + report.totals.tokens.cacheRead + report.totals.tokens.cacheWrite,
          )}
        />
        <Stat label="Output" value={formatTokens(report.totals.tokens.output + report.totals.tokens.reasoning)} />
        <Stat label="Est. cost" value={formatUsd(report.totals.costUsd)} />
      </View>

      <Card>
        <View style={local.cardHead}>
          <Text style={[local.cardTitle, { color: palette.text }]}>
            {metric === "cost" ? "Cost by day" : "Tokens by day"}
          </Text>
          <View style={local.metric}>
            <Segmented<Metric>
              label="Show"
              value={metric}
              onChange={onMetric}
              options={[
                { value: "cost", label: "Cost" },
                { value: "tokens", label: "Tokens" },
              ]}
            />
          </View>
        </View>
        <View
          style={local.chart}
          accessible
          accessibilityLabel={`${days.length} ${report.resolution === "hour" ? "hours" : "days"}, highest ${format(peak)}, total ${format(total)}`}
        >
          {days.map((day) => {
            const amount = value(day);
            const height = peak > 0 ? Math.max(amount > 0 ? 3 : 1, (amount / peak) * 120) : 1;
            return (
              <View key={day.date} style={local.barSlot}>
                <View
                  style={[local.bar, { height, backgroundColor: amount > 0 ? palette.accent : palette.separator }]}
                />
              </View>
            );
          })}
        </View>
        <View style={local.axis}>
          <Text style={[local.axisText, { color: palette.dim }]}>{shortDate(days[0]?.date)}</Text>
          <Text style={[local.axisText, { color: palette.dim }]}>{`Peak ${format(peak)}`}</Text>
          <Text style={[local.axisText, { color: palette.dim }]}>{shortDate(days.at(-1)?.date)}</Text>
        </View>
      </Card>

      <Breakdown title="By agent" rows={rows} total={total} format={format} />
      <Breakdown title="Top models" rows={models} total={total} format={format} mono />
    </>
  );
}

function shortDate(date: string | undefined): string {
  if (!date) return "";
  // An hour of the 24-hour range, "YYYY-MM-DDTHH".
  if (date.length > 10) return new Date(`${date}:00:00`).toLocaleTimeString(undefined, { hour: "numeric" });
  return new Date(`${date}T12:00:00`).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function Stat({ label, value }: { label: string; value: string }) {
  const palette = usePalette();
  return (
    <View
      style={[local.stat, { backgroundColor: palette.surface, borderColor: palette.border }]}
      accessible
      accessibilityLabel={`${label}, ${value}`}
    >
      <Text style={[local.statLabel, { color: palette.muted }]}>{label}</Text>
      <Text style={[local.statValue, { color: palette.text }]} numberOfLines={1} adjustsFontSizeToFit>
        {value}
      </Text>
    </View>
  );
}

function Breakdown({
  title,
  rows,
  total,
  format,
  mono: monospace = false,
}: {
  title: string;
  rows: { key: string; label: string; provider: string; amount: number }[];
  total: number;
  format: (value: number) => string;
  mono?: boolean;
}) {
  const palette = usePalette();
  if (rows.length === 0) return null;
  return (
    <Card>
      <Text style={[local.cardTitle, { color: palette.text }]}>{title}</Text>
      {rows.map((row) => {
        const share = total > 0 ? row.amount / total : 0;
        return (
          <View
            key={row.key}
            style={local.breakRow}
            accessible
            accessibilityLabel={`${row.label}, ${format(row.amount)}, ${Math.round(share * 100)}%`}
          >
            <View style={local.breakHead}>
              <ProviderMark provider={row.provider} size={16} color={palette.text} />
              <Text
                style={[local.breakLabel, { color: palette.text }, monospace ? local.mono : null]}
                numberOfLines={1}
              >
                {row.label}
              </Text>
              <Text style={[local.breakValue, { color: palette.text }]}>{format(row.amount)}</Text>
            </View>
            <View style={[local.track, { backgroundColor: palette.well }]}>
              <View style={[local.fill, { width: `${Math.max(1, share * 100)}%`, backgroundColor: palette.text }]} />
            </View>
          </View>
        );
      })}
    </Card>
  );
}

const local = StyleSheet.create({
  screen: { flex: 1 },
  content: { paddingHorizontal: space.lg, paddingTop: space.sm, gap: space.md },
  heading: { ...type.footnote, fontWeight: "600", marginTop: space.sm, paddingHorizontal: space.xs },
  note: { ...type.footnote, paddingHorizontal: space.xs },
  footnote: { ...type.caption, paddingHorizontal: space.xs, marginTop: space.sm },
  limitHead: { flexDirection: "row", alignItems: "center", gap: space.sm },
  limitName: { ...type.headline, fontWeight: "600", flex: 1 },
  window: { gap: 6 },
  windowGroup: { gap: space.md },
  pool: { flexDirection: "row", flexWrap: "wrap", columnGap: space.lg, rowGap: space.md },
  poolWindow: { gap: 6, flexBasis: "42%", flexGrow: 1 },
  poolTitle: {
    ...type.meta,
    fontWeight: "600",
    paddingTop: space.md,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  windowHead: { flexDirection: "row", justifyContent: "space-between" },
  windowLabel: { ...type.meta, fontWeight: "500" },
  windowValue: { ...type.meta, fontFamily: mono, fontVariant: ["tabular-nums"] },
  track: { height: 8, borderRadius: 4, overflow: "hidden" },
  fill: { height: 8, borderRadius: 4 },
  reset: { ...type.caption },
  stats: { flexDirection: "row", flexWrap: "wrap", gap: space.sm },
  stat: {
    flexBasis: "47%",
    flexGrow: 1,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    paddingVertical: space.md,
    paddingHorizontal: space.md,
    gap: 2,
  },
  statLabel: { ...type.caption },
  statValue: { ...type.title, fontWeight: "700", fontVariant: ["tabular-nums"] },
  cardHead: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm },
  cardTitle: { ...type.footnote, fontWeight: "600" },
  metric: { width: 150 },
  chart: { flexDirection: "row", alignItems: "flex-end", height: 124, gap: 2 },
  barSlot: { flex: 1, justifyContent: "flex-end" },
  bar: { borderTopLeftRadius: 3, borderTopRightRadius: 3 },
  axis: { flexDirection: "row", justifyContent: "space-between" },
  axisText: { ...type.caption, fontVariant: ["tabular-nums"] },
  breakRow: { gap: 6 },
  breakHead: { flexDirection: "row", alignItems: "center", gap: space.sm },
  breakLabel: { ...type.meta, flex: 1 },
  breakValue: { ...type.meta, fontFamily: mono, fontVariant: ["tabular-nums"] },
  mono: { fontFamily: mono },
});
