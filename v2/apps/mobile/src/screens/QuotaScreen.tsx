import type { Account, PlanLimitReading, PlanLimitsResult, PlanLimitWindow } from "@zli-v2/contracts";
import { useCallback, useEffect, useState } from "react";
import { RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useLink, useQuietSnapshot } from "../LinkContext.js";
import {
  limitTone,
  loginName,
  type Read,
  readAccounts,
  readLimits,
  shownReadings,
  windowGroups,
  windowLabel,
} from "../lib/usage.js";
import { formatResetIn } from "../lib/usageLimit.js";
import { providerName } from "../lib/views.js";
import { useNavigation } from "../navigation.js";
import { GUTTER, radius, space, type, usePalette } from "../theme.js";
import { Block, EmptyState, Header } from "../ui/components.js";
import { ProviderMark } from "../ui/ProviderMark.js";
import { ConnectionBanner } from "./ConnectionBanner.js";

/** How much of each signed-in plan is used and when it starts over. The desktop calls these plan limits. */
export function QuotaScreen() {
  const navigation = useNavigation();
  const link = useLink();
  const snapshot = useQuietSnapshot();
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const online = snapshot.state.kind === "online";
  const [limits, setLimits] = useState<Read<PlanLimitsResult>>();
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [reading, setReading] = useState(false);

  const load = useCallback(
    async (refresh: boolean) => {
      if (!online) return;
      const [nextLimits, saved] = await Promise.all([readLimits(link, refresh), readAccounts(link)]);
      if (saved.kind === "loaded") setAccounts(saved.value.accounts);
      setLimits(nextLimits);
    },
    [link, online],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  const pull = async () => {
    setReading(true);
    await load(true);
    setReading(false);
  };

  const providers = snapshot.projection?.providers;
  const readings = limits?.kind === "loaded" ? shownReadings(limits.value) : [];

  return (
    <View style={[local.screen, { backgroundColor: palette.canvas }]}>
      <Header title="Quota" subtitle={`On ${snapshot.pairing.desktopName}`} onBack={navigation.back} />
      <ConnectionBanner />
      <ScrollView
        contentContainerStyle={[local.content, { paddingBottom: insets.bottom + space.xxl }]}
        refreshControl={
          <RefreshControl
            refreshing={reading}
            onRefresh={() => void pull()}
            tintColor={palette.muted}
            colors={[palette.accent]}
            progressBackgroundColor={palette.raised}
          />
        }
      >
        {!limits ? (
          online ? (
            <EmptyState busy title="Reading your quota" />
          ) : (
            <Text style={[local.note, { color: palette.muted }]}>Offline</Text>
          )
        ) : limits.kind === "failed" ? (
          <Text style={[local.note, { color: palette.muted }]}>{limits.message}</Text>
        ) : readings.length === 0 ? (
          <Text style={[local.note, { color: palette.muted }]}>
            No quota to show. Sign in to an agent on the desktop to see it here.
          </Text>
        ) : (
          readings.map((entry, index) => (
            <Login
              key={`${entry.provider}:${entry.accountId}`}
              first={index === 0}
              reading={entry}
              name={providerName(entry.provider, providers)}
              login={loginName(entry, readings, accounts)}
            />
          ))
        )}
      </ScrollView>
    </View>
  );
}

/** One signed-in login: its agent, name and plan, then a bar for each of its limits. */
function Login({
  reading,
  name,
  login,
  first,
}: {
  reading: PlanLimitReading;
  name: string;
  login: string | undefined;
  first: boolean;
}) {
  const palette = usePalette();
  const now = Date.now();
  const groups = windowGroups(reading.windows);
  const freeResets = reading.state === "ok" ? (reading.freeResets?.available ?? 0) : 0;
  return (
    <Block first={first}>
      <View style={local.limitHead}>
        <ProviderMark provider={reading.provider} size={20} color={palette.text} />
        <Text style={[local.limitName, { color: palette.text }]} numberOfLines={1}>
          {name}
          {login ? <Text style={[local.login, { color: palette.muted }]}>{`  ${login}`}</Text> : null}
        </Text>
        {reading.plan ? <Text style={[local.plan, { color: palette.dim }]}>{reading.plan}</Text> : null}
      </View>
      {reading.state !== "ok" && reading.message ? (
        <Text style={[local.note, { color: palette.muted }]}>{reading.message}</Text>
      ) : null}
      {groups.map((group) => (
        <View key={group.title ?? "plan"} style={local.windowGroup}>
          {group.title ? <Text style={[local.poolTitle, { color: palette.muted }]}>{group.title}</Text> : null}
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
    </Block>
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
        <Text style={[local.windowValue, { color: palette.text }]}>{`${used}% used`}</Text>
      </View>
      <View style={[local.track, { backgroundColor: palette.raised }]}>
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

const local = StyleSheet.create({
  screen: { flex: 1 },
  content: { paddingHorizontal: GUTTER, paddingTop: space.sm },
  note: { ...type.footnote },
  plan: { ...type.meta },
  limitHead: { flexDirection: "row", alignItems: "center", gap: space.sm },
  limitName: { ...type.headline, fontWeight: "600", flex: 1 },
  login: { ...type.meta, fontWeight: "400" },
  window: { gap: 6 },
  windowGroup: { gap: space.md },
  pool: { flexDirection: "row", flexWrap: "wrap", columnGap: space.lg, rowGap: space.md },
  poolWindow: { gap: 6, flexBasis: "42%", flexGrow: 1 },
  poolTitle: { ...type.meta, fontWeight: "600", paddingTop: space.xs },
  windowHead: { flexDirection: "row", justifyContent: "space-between" },
  windowLabel: { ...type.meta },
  windowValue: { ...type.meta, fontVariant: ["tabular-nums"] },
  track: { height: 6, borderRadius: radius.round, overflow: "hidden" },
  fill: { height: 6, borderRadius: radius.round },
  reset: { ...type.caption },
});
