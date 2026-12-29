import { type FrameMode, frameDocument } from "@zli-v2/client-runtime";
import { useMemo, useState } from "react";
import { ActivityIndicator, Modal, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView } from "react-native-webview";

import { framePage, frameTheme, readHeight } from "../lib/framePage.js";
import { newId } from "../platform.js";
import { GUTTER, radius, space, type, usePalette } from "../theme.js";
import { IconButton, Tappable } from "./components.js";
import { Icon } from "./Icon.js";

/** The tallest a page stands in the chat. The rest of a longer one is read full screen. */
const MAX_HEIGHT = 460;
const STARTING_HEIGHT = 160;

function Frame({
  page,
  onHeight,
  scrolls = false,
}: {
  page: string;
  onHeight?: (height: number) => void;
  scrolls?: boolean;
}) {
  return (
    <WebView
      source={{ html: page }}
      style={local.web}
      originWhitelist={["*"]}
      // The page is already here. Anything it tries to open, in itself or its frame, is refused.
      onShouldStartLoadWithRequest={({ url }) => url.startsWith("about:")}
      setSupportMultipleWindows={false}
      javaScriptEnabled
      domStorageEnabled={false}
      allowFileAccess={false}
      incognito
      geolocationEnabled={false}
      // In the chat a drag has to move the chat, so only the full screen page keeps it.
      scrollEnabled={scrolls}
      nestedScrollEnabled={scrolls}
      showsHorizontalScrollIndicator={false}
      onMessage={({ nativeEvent }) => {
        const height = readHeight(nativeEvent.data);
        if (height !== undefined) onHeight?.(height);
      }}
    />
  );
}

/**
 * A page inside the chat, in a sandboxed frame that grows to its content. With `document` it is shown as it is, at a
 * fixed height, as an SVG preview is.
 */
export function PageFrame({
  html,
  title,
  mode,
  document,
  bordered = true,
}: {
  html: string;
  title: string;
  mode: FrameMode;
  /** A finished document that runs no script. */
  document?: string;
  bordered?: boolean;
}) {
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const [height, setHeight] = useState<number>();
  const [full, setFull] = useState(false);
  const page = useMemo(
    () => framePage(document ?? frameDocument(html, mode, frameTheme(palette), newId()), document === undefined),
    [html, mode, document, palette],
  );
  const ground = mode === "reply" || document ? "#fff" : palette.surface;
  return (
    <View
      style={
        bordered ? [local.box, { borderColor: palette.border, backgroundColor: ground }] : { backgroundColor: ground }
      }
    >
      <View style={{ height: document ? 260 : Math.min(MAX_HEIGHT, height ?? STARTING_HEIGHT) }}>
        {full ? null : <Frame page={page} onHeight={setHeight} />}
        {height === undefined && !document ? (
          <View style={local.loading} pointerEvents="none">
            <ActivityIndicator accessibilityLabel={`Loading ${title}`} color={palette.muted} />
          </View>
        ) : null}
      </View>
      <Tappable
        accessibilityRole="button"
        accessibilityLabel={`Open ${title} full screen`}
        onPress={() => setFull(true)}
        focusRadius={radius.sm}
        style={({ pressed }) => [
          local.open,
          { backgroundColor: pressed ? palette.overlay : palette.well, borderTopColor: palette.separator },
        ]}
      >
        <Text style={[local.openText, { color: palette.muted }]} numberOfLines={1}>
          {title}
        </Text>
        <Icon name="maximize" size={14} color={palette.muted} />
      </Tappable>
      {full ? (
        <Modal
          visible
          animationType="slide"
          statusBarTranslucent
          navigationBarTranslucent
          onRequestClose={() => setFull(false)}
        >
          <View style={[local.full, { backgroundColor: palette.surface, paddingTop: insets.top }]}>
            <View style={[local.bar, { borderBottomColor: palette.separator }]}>
              <Text style={[local.title, { color: palette.text }]} numberOfLines={1}>
                {title}
              </Text>
              <IconButton icon="x" label="Close" variant="plain" onPress={() => setFull(false)} />
            </View>
            <View style={[local.full, local.margin, { backgroundColor: ground, paddingBottom: insets.bottom }]}>
              <Frame page={page} scrolls />
            </View>
          </View>
        </Modal>
      ) : null}
    </View>
  );
}

const local = StyleSheet.create({
  box: { borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  web: { flex: 1, backgroundColor: "transparent" },
  loading: { ...StyleSheet.absoluteFill, alignItems: "center", justifyContent: "center" },
  open: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.sm,
    minHeight: 40,
    paddingHorizontal: space.md,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  openText: { ...type.caption, fontWeight: "500", flexShrink: 1 },
  full: { flex: 1 },
  margin: { paddingHorizontal: GUTTER, paddingTop: space.md },
  bar: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    paddingLeft: space.lg,
    paddingRight: space.xs,
    paddingVertical: space.xs,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  title: { ...type.footnote, flex: 1, fontWeight: "600" },
});
