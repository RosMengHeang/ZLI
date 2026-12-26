import { ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useConnectionLabel, useQuietSnapshot } from "../LinkContext.js";
import { QUALITY_LEVELS } from "../lib/buddyTeam.js";
import { type SettingsPage, useNavigation } from "../navigation.js";
import { useNotificationAccess } from "../notifications.js";
import { usePrefs } from "../PrefsContext.js";
import { mono, radius, space, type, usePalette } from "../theme.js";
import { Header, Row, Section, StatusText, Tappable } from "../ui/components.js";
import { Icon, type IconName } from "../ui/Icon.js";
import { THEME_NAMES } from "./SettingsPages.js";

/**
 * Settings as the desktop arranges them: the paired desktop on top, then one row per section, each opening
 * its own page. Everything here is kept on this phone; the desktop's own settings stay on the desktop.
 */
export function SettingsScreen() {
  const snapshot = useQuietSnapshot();
  const connection = useConnectionLabel();
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const { prefs } = usePrefs();
  const [access] = useNotificationAccess();
  const { pairing } = snapshot;
  const address = `${pairing.lastHost ?? pairing.hosts[0] ?? ""}:${pairing.port}`;
  const online = snapshot.state.kind === "online";
  const providers = snapshot.projection?.providers ?? [];
  const installed = providers.filter((provider) => provider.status === "found").length;
  const buddySettings = snapshot.projection?.buddySettings;
  const open = (page: SettingsPage) => navigation.push({ name: "settingsPage", page });

  const themeLabel =
    prefs.theme === "system" ? `System, ${THEME_NAMES[prefs.darkTheme]} at night` : THEME_NAMES[prefs.theme];
  const chatLabel = [
    prefs.whileWorking === "steer" ? "Send steers" : "Send queues",
    prefs.chatText === "default" ? undefined : `${prefs.chatText[0]?.toUpperCase()}${prefs.chatText.slice(1)} text`,
    prefs.steps === "open" ? "Steps listed" : undefined,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <View style={[local.screen, { backgroundColor: palette.canvas }]}>
      <Header large title="Settings" />
      <ScrollView contentContainerStyle={[local.content, { paddingBottom: insets.bottom + space.xxl }]}>
        <Tappable
          accessibilityRole="button"
          accessibilityLabel={`${pairing.desktopName}, ${connection}, ${address}`}
          accessibilityHint="Shows the pairing and lets you forget this desktop"
          onPress={() => open("desktop")}
          focusRadius={radius.island + 4}
          style={({ pressed }) => [
            local.hero,
            { backgroundColor: pressed ? palette.raised : palette.surface, borderColor: palette.border },
          ]}
        >
          <View style={[local.heroIcon, { backgroundColor: palette.well }]}>
            <Icon name="monitor" size={24} color={palette.text} />
          </View>
          <View style={local.heroText}>
            <Text style={[local.heroName, { color: palette.text }]} numberOfLines={1}>
              {pairing.desktopName}
            </Text>
            <Text style={[local.mono, { color: palette.muted }]} numberOfLines={1}>
              {address}
            </Text>
          </View>
          <StatusText label={connection} tone={online ? "green" : "neutral"} />
          <Icon name="chevronRight" size={18} color={palette.dim} />
        </Tappable>

        <Section title="This phone">
          <PageRow icon="palette" title="Appearance" subtitle={themeLabel} onPress={() => open("appearance")} />
          <PageRow icon="message" title="Chat" subtitle={chatLabel} onPress={() => open("chat")} />
          <PageRow
            icon="bell"
            title="Notifications"
            subtitle={access === "on" ? "Agent alerts on" : access === "blocked" ? "Blocked by the system" : "Off"}
            onPress={() => open("notifications")}
          />
        </Section>

        <Section title="Agents">
          <PageRow
            icon="chart"
            title="Usage"
            subtitle="Plan limits, tokens and cost"
            onPress={() => navigation.push({ name: "usage" })}
          />
          <PageRow
            icon="cpu"
            title="Providers"
            subtitle={
              snapshot.projection
                ? `${installed} of ${providers.length} installed on ${pairing.desktopName}`
                : "Waiting for the desktop"
            }
            onPress={() => open("providers")}
          />
        </Section>

        <Section title="Buddies">
          <PageRow
            icon="users"
            title="Team"
            subtitle={
              buddySettings?.paused
                ? "Paused: no new jobs start"
                : `Auto picks ${QUALITY_LEVELS.find((level) => level.value === (buddySettings?.quality ?? "balanced"))?.label ?? "Balanced"} models`
            }
            onPress={() => open("buddies")}
          />
        </Section>

        <Section>
          <PageRow icon="info" title="About" subtitle="ZLI Remote, version and build" onPress={() => open("about")} />
        </Section>
      </ScrollView>
    </View>
  );
}

function PageRow({
  icon,
  title,
  subtitle,
  onPress,
}: {
  icon: IconName;
  title: string;
  subtitle: string;
  onPress: () => void;
}) {
  const palette = usePalette();
  return (
    <Row
      leading={
        <View style={[local.tile, { backgroundColor: palette.well }]}>
          <Icon name={icon} size={18} color={palette.text} />
        </View>
      }
      title={title}
      subtitle={subtitle}
      chevron
      onPress={onPress}
    />
  );
}

const local = StyleSheet.create({
  screen: { flex: 1 },
  content: { paddingHorizontal: space.lg, paddingTop: space.sm, gap: space.xl },
  mono: { fontFamily: mono, ...type.meta },
  hero: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    padding: space.lg,
    borderRadius: radius.island + 4,
    borderWidth: StyleSheet.hairlineWidth,
  },
  heroIcon: { width: 44, height: 44, borderRadius: radius.md + 2, alignItems: "center", justifyContent: "center" },
  heroText: { flex: 1, gap: 2 },
  heroName: { ...type.headline, fontWeight: "700" },
  tile: { width: 32, height: 32, borderRadius: radius.sm, alignItems: "center", justifyContent: "center" },
});
