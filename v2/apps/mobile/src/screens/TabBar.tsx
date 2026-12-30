import { BlurView } from "expo-blur";
import { GlassView, isLiquidGlassAvailable } from "expo-glass-effect";
import { Activity, type ReactNode, useEffect, useRef, useState } from "react";
import { Animated, Easing, Platform, StyleSheet, Text, View } from "react-native";
import { SafeAreaInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";

import { useMachines, useProposals, useQuietProjection } from "../LinkContext.js";
import { buddyRows } from "../lib/buddies.js";
import { machinesWaiting } from "../lib/homeList.js";
import { glassTabBar } from "../lib/prefs.js";
import { limitedAgents } from "../lib/usageLimit.js";
import { pendingRequests } from "../lib/views.js";
import { type TabName, useNavigation } from "../navigation.js";
import { usePrefs } from "../PrefsContext.js";
import { space, type, usePalette } from "../theme.js";
import { BuddyGlyph } from "../ui/BuddyGlyph.js";
import { Tappable, useReducedMotion } from "../ui/components.js";
import { Icon, type IconName } from "../ui/Icon.js";

const TABS: { name: TabName; label: string; icon: IconName }[] = [
  { name: "home", label: "Chats", icon: "message" },
  { name: "buddies", label: "Buddies", icon: "users" },
  { name: "pulls", label: "PRs", icon: "pullRequest" },
  { name: "settings", label: "Settings", icon: "settings" },
];

/** The glass bar's own height, before the gap above the home indicator. */
const GLASS_HEIGHT = 66;
const GLASS_GAP = space.md;
/**
 * Apple's own Liquid Glass, on iOS 26 and later. Older iPhones draw the bar with a blur. Android has no cheap blur: it
 * draws the whole screen again for every frame, which made phones crawl, so its bar is a solid pane instead.
 */
const nativeGlass = Platform.OS === "ios" && isLiquidGlassAvailable();

/**
 * A tab's screen and the bar under it. The standard bar is a solid strip the screen sits above. The glass bar floats
 * over the screen's bottom edge, so the screen reaches the bottom and keeps clear of the bar by its bottom inset.
 * Which one shows is Settings > Appearance > Bottom bar. A tab that was opened stays mounted, so going back to it is
 * instant and finds it where it was left.
 */
export function TabLayout({ current, render }: { current: TabName; render: (tab: TabName) => ReactNode }) {
  const insets = useSafeAreaInsets();
  const glass = glassTabBar(usePrefs().prefs.tabBar, Platform.OS);
  const reduced = useReducedMotion();
  // The bar fades in each time its style changes, so the switch reads as one bar turning into the other.
  const shown = useRef(new Animated.Value(1)).current;
  const lastStyle = useRef(glass);
  useEffect(() => {
    if (lastStyle.current === glass) return;
    lastStyle.current = glass;
    if (reduced) return;
    shown.setValue(0);
    Animated.timing(shown, {
      toValue: 1,
      duration: 240,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    }).start();
  }, [glass, reduced, shown]);

  const enter = useRef(new Animated.Value(1)).current;
  const lastTab = useRef(current);
  useEffect(() => {
    if (lastTab.current === current) return;
    lastTab.current = current;
    if (reduced) return;
    enter.setValue(0);
    Animated.timing(enter, {
      toValue: 1,
      duration: 200,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    }).start();
  }, [current, reduced, enter]);

  const [opened, setOpened] = useState<readonly TabName[]>([current]);
  if (!opened.includes(current)) setOpened([...opened, current]);

  const clearance = glass ? GLASS_HEIGHT + GLASS_GAP + Math.max(insets.bottom, space.sm) : 0;
  // The same views whichever bar shows, so switching never rebuilds the screen or loses its scroll; only the
  // screen's bottom inset and the bar change.
  const screen = (
    <SafeAreaInsetsContext.Provider value={{ ...insets, bottom: clearance }}>
      <Animated.View
        style={[
          local.screen,
          {
            opacity: enter,
            transform: [{ translateY: enter.interpolate({ inputRange: [0, 1], outputRange: [8, 0] }) }],
          },
        ]}
      >
        {opened.map((tab) => (
          <Activity key={tab} mode={tab === current ? "visible" : "hidden"}>
            <View style={local.screen}>{render(tab)}</View>
          </Activity>
        ))}
      </Animated.View>
    </SafeAreaInsetsContext.Provider>
  );
  return (
    <View style={local.screen}>
      <View style={local.screen}>{screen}</View>
      <Animated.View
        pointerEvents="box-none"
        style={[
          glass ? local.glassLayer : null,
          {
            opacity: shown,
            transform: [{ translateY: shown.interpolate({ inputRange: [0, 1], outputRange: [16, 0] }) }],
          },
        ]}
      >
        <TabBar current={current} glass={glass} />
      </Animated.View>
    </View>
  );
}

function TabBar({ current, glass = false }: { current: TabName; glass?: boolean }) {
  const navigation = useNavigation();
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const projection = useQuietProjection();
  const machines = useMachines();
  const proposals = useProposals();
  const dark = palette.scheme === "dark";
  // Counts of things waiting on the person, the only reason a tab carries a number.
  const badges: Partial<Record<TabName, number>> = {
    home:
      pendingRequests(projection).length +
      limitedAgents(projection).length +
      machinesWaiting(machines) +
      proposals.length,
    buddies: buddyRows(projection).filter((row) => row.status.tone === "amber").length,
  };
  // The picked tab sits in a rounded capsule: a pane of glass on the glass bar, the raised fill on the strip. On
  // white, a lighter pane would not show, so there it is a darker one.
  const capsule = glass ? (dark ? "rgba(255, 255, 255, 0.14)" : "rgba(0, 0, 0, 0.06)") : palette.raised;
  // One capsule for the whole row, measured from the tabs and sprung across to the picked one, so changing tab
  // slides rather than jumps.
  const reduced = useReducedMotion();
  const [frames, setFrames] = useState<Record<number, { x: number; y: number; width: number; height: number }>>({});
  const index = Math.max(
    0,
    TABS.findIndex((tab) => tab.name === current),
  );
  const frame = frames[index];
  const slide = useRef(new Animated.Value(0)).current;
  const placed = useRef(false);
  useEffect(() => {
    if (!frame) return;
    if (!placed.current || reduced) {
      placed.current = true;
      slide.setValue(frame.x);
      return;
    }
    Animated.spring(slide, { toValue: frame.x, useNativeDriver: true, speed: 18, bounciness: 0 }).start();
  }, [frame, reduced, slide]);
  const capsuleView = frame ? (
    <Animated.View
      pointerEvents="none"
      style={[
        local.capsule,
        {
          top: frame.y,
          width: frame.width,
          height: frame.height,
          borderRadius: frame.height / 2,
          backgroundColor: capsule,
          transform: [{ translateX: slide }],
        },
      ]}
    />
  ) : null;

  const tabs = TABS.map((tab, position) => {
    const selected = tab.name === current;
    const badge = badges[tab.name] ?? 0;
    const color = selected ? palette.text : palette.muted;
    return (
      <Tappable
        key={tab.name}
        accessibilityRole="tab"
        accessibilityState={{ selected }}
        accessibilityLabel={badge > 0 ? `${tab.label}, ${badge} waiting on you` : tab.label}
        onPress={() => {
          if (!selected) navigation.tab(tab.name);
        }}
        focusRadius={TAB_RADIUS}
        onLayout={(event) => {
          const { x, y, width, height } = event.nativeEvent.layout;
          setFrames((current) => {
            const known = current[position];
            return known && known.x === x && known.y === y && known.width === width && known.height === height
              ? current
              : { ...current, [position]: { x, y, width, height } };
          });
        }}
        style={({ pressed }) => [
          glass ? local.glassTab : local.tab,
          pressed && !selected ? { backgroundColor: palette.overlay } : null,
        ]}
      >
        <View style={local.icon}>
          {tab.name === "buddies" ? (
            <BuddyGlyph size={22} color={color} eyes={glass ? palette.surface : capsule} filled={selected} />
          ) : (
            <Icon name={tab.icon} size={22} color={color} strokeWidth={selected ? 2.25 : 1.75} />
          )}
          {badge > 0 ? (
            <View style={[local.badge, { backgroundColor: palette.tones.amber.ink, borderColor: palette.canvas }]}>
              <Text style={[local.badgeText, { color: palette.canvas }]}>{badge > 9 ? "9+" : badge}</Text>
            </View>
          ) : null}
        </View>
        <Text style={[local.label, { color }, selected ? local.labelSelected : null]}>{tab.label}</Text>
      </Tappable>
    );
  });

  if (!glass) {
    return (
      <View
        accessibilityRole="tabbar"
        style={[
          local.bar,
          { paddingBottom: insets.bottom + space.xs, backgroundColor: palette.canvas, borderColor: palette.border },
        ]}
      >
        {capsuleView}
        {tabs}
      </View>
    );
  }
  const bottomOffset = Math.max(insets.bottom, space.sm) + GLASS_GAP / 2;
  const fadeAbove = 28;
  const fadeHeight = bottomOffset + GLASS_HEIGHT + fadeAbove;
  const solidAt = fadeAbove / fadeHeight;
  return (
    <View pointerEvents="box-none" style={local.glassRoot}>
      <View pointerEvents="none" style={[local.fadeWrap, { height: fadeHeight }]}>
        <Svg width="100%" height="100%" preserveAspectRatio="none">
          <Defs>
            <LinearGradient id="tabBarFade" x1="0" y1="0" x2="0" y2="1">
              <Stop offset="0" stopColor={palette.canvas} stopOpacity={0} />
              <Stop offset={Math.max(0.05, solidAt * 0.65)} stopColor={palette.canvas} stopOpacity={0.85} />
              <Stop offset={solidAt} stopColor={palette.canvas} stopOpacity={1} />
              <Stop offset="1" stopColor={palette.canvas} stopOpacity={1} />
            </LinearGradient>
          </Defs>
          <Rect x="0" y="0" width="100%" height="100%" fill="url(#tabBarFade)" />
        </Svg>
      </View>
      <View pointerEvents="box-none" style={[local.floatWrap, { bottom: bottomOffset }]}>
        <View style={[local.shadow, { shadowOpacity: dark ? 0.45 : 0.1, elevation: dark ? 0 : 3 }]}>
          {nativeGlass ? (
            <GlassView style={local.float} glassEffectStyle="regular" isInteractive>
              <View accessibilityRole="tabbar" style={local.floatRow}>
                {capsuleView}
                {tabs}
              </View>
            </GlassView>
          ) : (
            <View style={[local.float, { borderColor: dark ? "rgba(255, 255, 255, 0.16)" : palette.border }]}>
              {Platform.OS === "ios" ? (
                <BlurView intensity={dark ? 60 : 80} tint={dark ? "dark" : "light"} style={StyleSheet.absoluteFill} />
              ) : null}
              {/* Over the blur a thin wash keeps the labels readable. Alone, it hides what passes under. */}
              <View
                style={[
                  StyleSheet.absoluteFill,
                  {
                    backgroundColor: dark
                      ? `rgba(30, 30, 35, ${Platform.OS === "ios" ? 0.32 : 1})`
                      : `rgba(255, 255, 255, ${Platform.OS === "ios" ? 0.28 : 1})`,
                  },
                ]}
              />
              <View accessibilityRole="tabbar" style={local.floatRow}>
                {capsuleView}
                {tabs}
              </View>
            </View>
          )}
        </View>
      </View>
    </View>
  );
}

/** Tabs are capsules, so a press, focus or the picked state is never a square. */
const TAB_RADIUS = 24;

const local = StyleSheet.create({
  screen: { flex: 1 },
  capsule: { position: "absolute", left: 0 },
  bar: {
    flexDirection: "row",
    gap: space.xs,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: space.xs + 2,
    paddingHorizontal: space.sm,
  },
  tab: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: 2,
    minHeight: 52,
    borderRadius: TAB_RADIUS,
    overflow: "hidden",
  },
  glassTab: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: 1,
    height: GLASS_HEIGHT - 12,
    borderRadius: (GLASS_HEIGHT - 12) / 2,
    overflow: "hidden",
  },
  icon: { height: 26, justifyContent: "center", alignItems: "center" },
  glassLayer: { position: "absolute", left: 0, right: 0, bottom: 0, top: 0 },
  glassRoot: { position: "absolute", left: 0, right: 0, bottom: 0, top: 0 },
  fadeWrap: { position: "absolute", left: 0, right: 0, bottom: 0 },
  floatWrap: { position: "absolute", left: space.lg, right: space.lg },
  shadow: {
    borderRadius: GLASS_HEIGHT / 2,
    shadowColor: "#000",
    shadowRadius: 22,
    shadowOffset: { width: 0, height: 10 },
  },
  float: {
    height: GLASS_HEIGHT,
    borderRadius: GLASS_HEIGHT / 2,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  floatRow: { flex: 1, flexDirection: "row", alignItems: "center", paddingHorizontal: 6, gap: 2 },
  badge: {
    position: "absolute",
    top: -4,
    right: -12,
    minWidth: 18,
    height: 18,
    paddingHorizontal: 4,
    borderRadius: 9,
    borderWidth: 2,
    alignItems: "center",
    justifyContent: "center",
  },
  badgeText: { fontSize: 10, lineHeight: 12, fontWeight: "700", fontVariant: ["tabular-nums"] },
  label: { ...type.caption, fontWeight: "500" },
  labelSelected: { fontWeight: "700" },
});
