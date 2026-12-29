import { type Citation, hostOf, isPrivateHost, type Source } from "@zli-v2/client-runtime";
import { createContext, useState } from "react";
import { Image, Linking, StyleSheet, Text, View } from "react-native";
import Svg, { Path } from "react-native-svg";

import { radius, space, type, usePalette } from "../theme.js";
import { Tappable } from "./components.js";
import { Icon } from "./Icon.js";

/** The sources of the turn a reply belongs to, so its links to them read as citations. */
export const CitationContext = createContext<ReadonlyMap<string, Citation> | undefined>(undefined);

export function openWebLink(url: string): void {
  void Linking.openURL(url).catch(() => {});
}

/** GitHub's own icon is black and would vanish on a dark theme, so these are drawn. */
const SITE_LOGOS: Record<string, { path: string; color?: string }> = {
  "github.com": {
    path: "M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12",
  },
  "gitlab.com": {
    path: "m23.6004 9.5927-.0337-.0862L20.3.9814a.851.851 0 0 0-.3362-.405.8748.8748 0 0 0-.9997.0539.8748.8748 0 0 0-.29.4399l-2.2055 6.748H7.5375l-2.2057-6.748a.8573.8573 0 0 0-.29-.4412.8748.8748 0 0 0-.9997-.0537.8585.8585 0 0 0-.3362.4049L.4332 9.5015l-.0325.0862a6.0657 6.0657 0 0 0 2.0119 7.0105l.0113.0087.03.0213 4.976 3.7264 2.462 1.8633 1.4995 1.1321a1.0085 1.0085 0 0 0 1.2197 0l1.4995-1.1321 2.4619-1.8633 5.006-3.7489.0125-.01a6.0682 6.0682 0 0 0 2.0094-7.003z",
    color: "#FC6D26",
  },
};

/** The site's icon, or its first letter when the icon cannot load, as when the phone is offline. */
export function SiteIcon({ host, size = 14 }: { host: string; size?: number }) {
  const palette = usePalette();
  const [failed, setFailed] = useState(false);
  const logo = SITE_LOGOS[host];
  const box = { width: size, height: size };
  if (isPrivateHost(host)) {
    return (
      <View style={box}>
        <Icon name="globe" size={size} color={palette.muted} />
      </View>
    );
  }
  if (logo) {
    return (
      <View style={box}>
        <Svg width={size} height={size} viewBox="0 0 24 24" pointerEvents="none">
          <Path d={logo.path} fill={logo.color ?? palette.text} />
        </Svg>
      </View>
    );
  }
  if (failed) {
    return (
      <View style={[box, local.letter, { backgroundColor: palette.overlay }]}>
        <Text style={{ fontSize: size * 0.68, lineHeight: size, fontWeight: "700", color: palette.muted }}>
          {host.charAt(0).toUpperCase()}
        </Text>
      </View>
    );
  }
  return (
    <Image
      source={{ uri: `https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=64` }}
      style={[box, local.favicon]}
      onError={() => setFailed(true)}
      accessibilityElementsHidden
      importantForAccessibility="no"
    />
  );
}

/** A site's icon in a line of text. React Native lays a view out inside text only when its size is fixed. */
export function InlineSiteIcon({ host, fontSize }: { host: string; fontSize: number }) {
  const size = Math.round(fontSize * 0.95);
  return (
    <View style={{ width: size + 5, height: size, transform: [{ translateY: Math.round(fontSize * 0.14) }] }}>
      <SiteIcon host={host} size={size} />
    </View>
  );
}

/** The pages one web step looked at, as small site chips under the step. */
export function SourceChips({ urls }: { urls: readonly Source[] }) {
  const palette = usePalette();
  return (
    <View style={local.chips} accessibilityLabel="Pages">
      {urls.map((source) => {
        const host = hostOf(source.url);
        return (
          <Tappable
            key={source.url}
            accessibilityRole="link"
            accessibilityLabel={source.title ? `${source.title}, ${host}` : host}
            onPress={() => openWebLink(source.url)}
            hitSlop={4}
            focusRadius={radius.round}
            style={({ pressed }) => [
              local.chip,
              { backgroundColor: pressed ? palette.overlay : palette.surface, borderColor: palette.border },
            ]}
          >
            <SiteIcon host={host} size={13} />
            <Text style={[local.chipText, { color: palette.muted }]} numberOfLines={1}>
              {host}
            </Text>
          </Tappable>
        );
      })}
    </View>
  );
}

/** Site icons the folded Sources row shows, overlapped like a deck. */
const MAX_DECK = 4;

/** Under a reply that searched the web: one quiet row that opens to the pages it drew on. */
export function SourcesRow({ sources }: { sources: readonly Source[] }) {
  const palette = usePalette();
  const [open, setOpen] = useState(false);
  const hosts = [...new Set(sources.map((source) => hostOf(source.url)))].slice(0, MAX_DECK);
  return (
    <View style={local.sources}>
      <Tappable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={`Sources, ${sources.length}`}
        onPress={() => setOpen((value) => !value)}
        hitSlop={6}
        focusRadius={radius.round}
        style={({ pressed }) => [
          local.toggle,
          { backgroundColor: pressed ? palette.overlay : palette.surface, borderColor: palette.border },
        ]}
      >
        <View style={local.deck}>
          {hosts.map((host, index) => (
            <View
              key={host}
              style={[
                local.deckIcon,
                { backgroundColor: palette.surface, marginLeft: index === 0 ? 0 : -5, zIndex: MAX_DECK - index },
              ]}
            >
              <SiteIcon host={host} size={14} />
            </View>
          ))}
        </View>
        <Text style={[local.toggleText, { color: palette.muted }]}>
          {`${sources.length} ${sources.length === 1 ? "source" : "sources"}`}
        </Text>
        <Icon name={open ? "chevronUp" : "chevronDown"} size={13} color={palette.dim} />
      </Tappable>
      {open ? (
        <View style={[local.list, { backgroundColor: palette.surface, borderColor: palette.border }]}>
          {sources.map((source, index) => {
            const host = hostOf(source.url);
            return (
              <Tappable
                key={source.url}
                accessibilityRole="link"
                accessibilityLabel={`Source ${index + 1}, ${source.title ?? host}`}
                onPress={() => openWebLink(source.url)}
                focusRadius={radius.md}
                style={({ pressed }) => [
                  local.item,
                  index > 0 ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.separator } : null,
                  pressed ? { backgroundColor: palette.overlay } : null,
                ]}
              >
                <Text style={[local.number, { color: palette.dim }]}>{index + 1}</Text>
                <SiteIcon host={host} size={18} />
                <View style={local.itemText}>
                  <Text style={[local.title, { color: palette.text }]} numberOfLines={2}>
                    {source.title ?? host}
                  </Text>
                  {source.title ? (
                    <Text style={[local.host, { color: palette.muted }]} numberOfLines={1}>
                      {host}
                    </Text>
                  ) : null}
                </View>
                <Icon name="external" size={14} color={palette.dim} />
              </Tappable>
            );
          })}
        </View>
      ) : null}
    </View>
  );
}

const local = StyleSheet.create({
  favicon: { borderRadius: 3 },
  letter: { alignItems: "center", justifyContent: "center", borderRadius: 3, overflow: "hidden" },
  chips: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  chip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    maxWidth: "100%",
    minHeight: 28,
    paddingHorizontal: 9,
    borderRadius: radius.round,
    borderWidth: StyleSheet.hairlineWidth,
  },
  chipText: { ...type.caption, flexShrink: 1 },
  sources: { gap: space.sm },
  toggle: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "flex-start",
    gap: 7,
    minHeight: 32,
    paddingLeft: 8,
    paddingRight: 10,
    borderRadius: radius.round,
    borderWidth: StyleSheet.hairlineWidth,
  },
  deck: { flexDirection: "row", alignItems: "center" },
  deckIcon: { padding: 1.5, borderRadius: 5 },
  toggleText: { ...type.caption, fontWeight: "500", fontVariant: ["tabular-nums"] },
  list: { borderRadius: radius.island, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  item: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    minHeight: 48,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
  },
  number: { ...type.caption, minWidth: 14, textAlign: "right", fontVariant: ["tabular-nums"] },
  itemText: { flex: 1, minWidth: 0 },
  title: { ...type.footnote },
  host: { ...type.caption },
});
