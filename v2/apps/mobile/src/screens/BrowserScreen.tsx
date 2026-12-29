import { type BrowserTabId, type BrowserTabProjection, WorktreeId } from "@zli-v2/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Image,
  type LayoutChangeEvent,
  PanResponder,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useLink, useQuietSnapshot } from "../LinkContext.js";
import { isLoopbackUrl, normalizeLoopbackUrl } from "../lib/previewTunnel.js";
import { useNavigation } from "../navigation.js";
import { mono, radius, space, TAP, type, usePalette } from "../theme.js";
import { Button, EmptyState, Header, Tappable } from "../ui/components.js";
import { Icon } from "../ui/Icon.js";

type StreamFrame = {
  readonly data: string;
  readonly width: number;
  readonly height: number;
};

/**
 * Streams a desktop browser tab to the phone over the encrypted mobile gateway using CDP screencast
 * frames, forwarding tap, scroll, navigation, and text input back to the desktop.
 */
export function BrowserScreen({
  worktreeId,
  threadId,
  browserTabId: initialTabId,
  initialUrl,
}: {
  worktreeId: string;
  threadId?: string;
  browserTabId?: string;
  initialUrl?: string;
}) {
  const link = useLink();
  const snapshot = useQuietSnapshot();
  const navigation = useNavigation();
  const palette = usePalette();
  const insets = useSafeAreaInsets();

  const parsedWorktreeId = useMemo(() => WorktreeId.parse(worktreeId), [worktreeId]);
  const [tabs, setTabs] = useState<BrowserTabProjection[]>([]);
  const [selectedTabId, setSelectedTabId] = useState<BrowserTabId | undefined>(
    initialTabId ? (initialTabId as BrowserTabId) : undefined,
  );
  const [frame, setFrame] = useState<StreamFrame | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [urlDraft, setUrlDraft] = useState(initialUrl ?? "http://localhost:3000");
  const [editingUrl, setEditingUrl] = useState(false);
  const [showKeyboardBar, setShowKeyboardBar] = useState(false);
  const [textDraft, setTextDraft] = useState("");
  const [stageSize, setStageSize] = useState({ width: 360, height: 560 });

  const frameRef = useRef<StreamFrame | undefined>(undefined);
  frameRef.current = frame;
  const stageRef = useRef(stageSize);
  stageRef.current = stageSize;
  const selectedRef = useRef<BrowserTabId | undefined>(selectedTabId);
  selectedRef.current = selectedTabId;

  const online = snapshot.state.kind === "online";
  const browserSupported = snapshot.capabilities.browser;
  const paced = snapshot.capabilities.browserPacing;
  const tunnelSupported = snapshot.capabilities.previewTunnel;

  const activeTab = useMemo(() => tabs.find((t) => t.browserTabId === selectedTabId) ?? tabs[0], [tabs, selectedTabId]);

  // Sync URL bar when the active tab navigates, unless the user is currently typing a URL.
  useEffect(() => {
    if (activeTab && !editingUrl) setUrlDraft(activeTab.url);
  }, [activeTab?.url, editingUrl, activeTab]);

  // Subscribe to tab updates, frames, and errors from the desktop gateway.
  useEffect(() => {
    const unsub = link.subscribeControl((message) => {
      if (message.type === "gateway.browser.tabs") {
        setTabs(message.tabs);
        setSelectedTabId((current) => {
          if (current && message.tabs.some((t) => t.browserTabId === current)) return current;
          return message.tabs[0]?.browserTabId;
        });
        return;
      }
      if (message.type === "gateway.browser.frame") {
        // Said for every frame, also one from a tab just left, or the desktop would wait for it.
        if (paced) link.sendControl({ type: "gateway.browser.received", browserTabId: message.browserTabId });
        if (message.browserTabId === selectedRef.current) {
          setError(undefined);
          setFrame({ data: message.data, width: message.width, height: message.height });
        }
        return;
      }
      if (message.type === "gateway.browser.error") {
        if (!message.browserTabId || message.browserTabId === selectedRef.current) {
          setError(message.message);
        }
      }
    });
    return unsub;
  }, [link, paced]);

  // Request tab list whenever we connect (or reconnect).
  useEffect(() => {
    void snapshot.generation;
    if (!online || !browserSupported) return;
    link.sendControl({ type: "gateway.browser.list", worktreeId: parsedWorktreeId });
    if (initialUrl) {
      link.sendControl({ type: "gateway.browser.open", worktreeId: parsedWorktreeId, url: initialUrl });
    }
  }, [link, online, browserSupported, parsedWorktreeId, initialUrl, snapshot.generation]);

  // Subscribe to screencast frames for the selected tab.
  useEffect(() => {
    void snapshot.generation;
    const tabId = activeTab?.browserTabId;
    if (!online || !browserSupported || !tabId) {
      setFrame(undefined);
      return;
    }
    setFrame(undefined);
    setError(undefined);
    link.sendControl({
      type: "gateway.browser.subscribe",
      browserTabId: tabId,
      maxWidth: Math.min(1280, Math.max(360, Math.round(stageRef.current.width * 2))),
      maxHeight: Math.min(1920, Math.max(480, Math.round(stageRef.current.height * 2))),
      quality: 70,
      paced: true,
    });
    return () => {
      link.sendControl({ type: "gateway.browser.unsubscribe", browserTabId: tabId });
    };
  }, [link, online, browserSupported, activeTab?.browserTabId, snapshot.generation]);

  const toRemotePoint = useCallback((locationX: number, locationY: number) => {
    const currentFrame = frameRef.current;
    const stage = stageRef.current;
    if (!currentFrame || stage.width <= 0 || stage.height <= 0) return undefined;
    // Image uses resizeMode="contain", so compute the fitted rect inside the stage.
    const scale = Math.min(stage.width / currentFrame.width, stage.height / currentFrame.height);
    const drawnWidth = currentFrame.width * scale;
    const drawnHeight = currentFrame.height * scale;
    const offsetX = (stage.width - drawnWidth) / 2;
    const offsetY = (stage.height - drawnHeight) / 2;
    const x = Math.max(0, Math.min(currentFrame.width, (locationX - offsetX) / scale));
    const y = Math.max(0, Math.min(currentFrame.height, (locationY - offsetY) / scale));
    return { x: Math.round(x), y: Math.round(y) };
  }, []);

  const lastDragY = useRef(0);
  const movedDuringTouch = useRef(false);

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: () => true,
        onPanResponderGrant: () => {
          lastDragY.current = 0;
          movedDuringTouch.current = false;
        },
        onPanResponderMove: (evt, gesture) => {
          const tabId = selectedRef.current;
          if (!tabId) return;
          const dy = gesture.dy - lastDragY.current;
          if (Math.abs(gesture.dy) > 8 || Math.abs(gesture.dx) > 8) movedDuringTouch.current = true;
          // Small steps add up until they are worth sending, so a slow drag scrolls too.
          if (Math.abs(dy) < 2) return;
          lastDragY.current = gesture.dy;
          const pt = toRemotePoint(evt.nativeEvent.locationX, evt.nativeEvent.locationY);
          if (!pt) return;
          link.sendControl({
            type: "gateway.browser.input",
            browserTabId: tabId,
            event: { kind: "wheel", x: pt.x, y: pt.y, deltaX: 0, deltaY: -dy * 2 },
          });
        },
        onPanResponderRelease: (evt) => {
          const tabId = selectedRef.current;
          if (!tabId || movedDuringTouch.current) return;
          const pt = toRemotePoint(evt.nativeEvent.locationX, evt.nativeEvent.locationY);
          if (!pt) return;
          link.sendControl({
            type: "gateway.browser.input",
            browserTabId: tabId,
            event: { kind: "mouseDown", x: pt.x, y: pt.y, button: "left", clickCount: 1 },
          });
          link.sendControl({
            type: "gateway.browser.input",
            browserTabId: tabId,
            event: { kind: "mouseUp", x: pt.x, y: pt.y, button: "left", clickCount: 1 },
          });
        },
      }),
    [link, toRemotePoint],
  );

  const submitUrl = () => {
    setEditingUrl(false);
    let target = urlDraft.trim();
    if (!target) return;
    if (!/^https?:\/\//iu.test(target)) target = `http://${target}`;
    if (activeTab) {
      link.sendControl({ type: "gateway.browser.navigate", browserTabId: activeTab.browserTabId, url: target });
    } else {
      link.sendControl({ type: "gateway.browser.open", worktreeId: parsedWorktreeId, url: target });
    }
  };

  const openNewTab = () => {
    let target = urlDraft.trim() || "http://localhost:3000";
    if (!/^https?:\/\//iu.test(target)) target = `http://${target}`;
    link.sendControl({ type: "gateway.browser.open", worktreeId: parsedWorktreeId, url: target });
  };

  const sendText = () => {
    if (!activeTab || !textDraft) return;
    link.sendControl({
      type: "gateway.browser.input",
      browserTabId: activeTab.browserTabId,
      event: { kind: "text", text: textDraft },
    });
    setTextDraft("");
  };

  const sendKey = (key: string) => {
    if (!activeTab) return;
    link.sendControl({
      type: "gateway.browser.input",
      browserTabId: activeTab.browserTabId,
      event: { kind: "keyDown", key },
    });
    link.sendControl({
      type: "gateway.browser.input",
      browserTabId: activeTab.browserTabId,
      event: { kind: "keyUp", key },
    });
  };

  const onStageLayout = (event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    if (width > 0 && height > 0) setStageSize({ width, height });
  };

  const canOpenLocally = activeTab && tunnelSupported && isLoopbackUrl(activeTab.url);

  if (!online) {
    return (
      <View style={[styles.root, { backgroundColor: palette.canvas }]}>
        <Header title="Browser" onBack={navigation.back} />
        <EmptyState title="Offline" message="Reconnect to your desktop to stream browser tabs." />
      </View>
    );
  }

  if (!browserSupported) {
    return (
      <View style={[styles.root, { backgroundColor: palette.canvas }]}>
        <Header title="Browser" onBack={navigation.back} />
        <EmptyState
          title="Update ZLI on your desktop"
          message="This desktop version does not support streaming browser tabs to mobile yet."
        />
      </View>
    );
  }

  return (
    <View style={[styles.root, { backgroundColor: palette.canvas, paddingBottom: insets.bottom }]}>
      <Header
        title="Browser"
        subtitle={activeTab?.title || (activeTab ? activeTab.url : "Desktop tabs")}
        onBack={navigation.back}
        actions={
          <Tappable accessibilityRole="button" accessibilityLabel="New tab" onPress={openNewTab} style={styles.iconBtn}>
            <Icon name="plus" size={20} color={palette.text} />
          </Tappable>
        }
      />

      {/* Tab strip */}
      {tabs.length > 0 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={[styles.tabStrip, { borderBottomColor: palette.border }]}
          contentContainerStyle={styles.tabStripContent}
        >
          {tabs.map((tab) => {
            const selected = tab.browserTabId === activeTab?.browserTabId;
            return (
              <Tappable
                key={tab.browserTabId}
                accessibilityRole="tab"
                accessibilityState={{ selected }}
                onPress={() => setSelectedTabId(tab.browserTabId)}
                style={[
                  styles.tabChip,
                  {
                    backgroundColor: selected ? palette.surface : palette.well,
                    borderColor: selected ? palette.accent : palette.border,
                  },
                ]}
              >
                <Text numberOfLines={1} style={[styles.tabLabel, { color: selected ? palette.text : palette.muted }]}>
                  {tab.title || tab.url.replace(/^https?:\/\//u, "")}
                </Text>
                <Tappable
                  accessibilityRole="button"
                  accessibilityLabel="Close tab"
                  hitSlop={6}
                  onPress={() => link.sendControl({ type: "gateway.browser.close", browserTabId: tab.browserTabId })}
                >
                  <Icon name="x" size={14} color={palette.dim} />
                </Tappable>
              </Tappable>
            );
          })}
        </ScrollView>
      ) : null}

      {/* Browser address & control bar */}
      <View style={[styles.toolbar, { borderBottomColor: palette.border, backgroundColor: palette.surface }]}>
        <Tappable
          accessibilityRole="button"
          accessibilityLabel="Back"
          disabled={!activeTab}
          onPress={() =>
            activeTab &&
            link.sendControl({ type: "gateway.browser.nav", browserTabId: activeTab.browserTabId, action: "back" })
          }
          style={[styles.navBtn, !activeTab && styles.disabled]}
        >
          <Icon name="arrowLeft" size={18} color={palette.text} />
        </Tappable>
        <Tappable
          accessibilityRole="button"
          accessibilityLabel="Reload"
          disabled={!activeTab}
          onPress={() =>
            activeTab &&
            link.sendControl({ type: "gateway.browser.nav", browserTabId: activeTab.browserTabId, action: "reload" })
          }
          style={[styles.navBtn, !activeTab && styles.disabled]}
        >
          <Icon name="reload" size={18} color={palette.text} />
        </Tappable>
        <TextInput
          value={urlDraft}
          onChangeText={setUrlDraft}
          onFocus={() => setEditingUrl(true)}
          onBlur={() => setEditingUrl(false)}
          onSubmitEditing={submitUrl}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          returnKeyType="go"
          placeholder="http://localhost:3000"
          placeholderTextColor={palette.dim}
          style={[
            styles.urlInput,
            {
              color: palette.text,
              backgroundColor: palette.well,
              borderColor: editingUrl ? palette.accent : palette.border,
            },
          ]}
        />
        <Tappable
          accessibilityRole="button"
          accessibilityLabel="Toggle keyboard input"
          onPress={() => setShowKeyboardBar((v) => !v)}
          style={[styles.navBtn, showKeyboardBar && { backgroundColor: palette.well, borderRadius: radius.sm }]}
        >
          <Icon name="pencil" size={18} color={showKeyboardBar ? palette.accent : palette.text} />
        </Tappable>
      </View>

      {/* Open on this device banner for localhost dev servers */}
      {canOpenLocally ? (
        <View style={[styles.localBanner, { backgroundColor: palette.well, borderBottomColor: palette.border }]}>
          <View style={{ flex: 1 }}>
            <Text style={[type.meta, { color: palette.text, fontWeight: "600" }]}>Local dev server detected</Text>
            <Text style={[type.caption, { color: palette.muted }]}>
              Open natively on this phone for smooth touch scrolling and HMR.
            </Text>
          </View>
          <Button
            label="Open on this device"
            variant="primary"
            icon="smartphone"
            onPress={() =>
              navigation.push({
                name: "localPreview",
                url: normalizeLoopbackUrl(activeTab.url),
                worktreeId,
                ...(threadId ? { threadId } : {}),
              })
            }
          />
        </View>
      ) : null}

      {/* Streamed viewport */}
      <View style={styles.stage} onLayout={onStageLayout} {...panResponder.panHandlers}>
        {!activeTab ? (
          <EmptyState
            title="No browser tabs open"
            message="Open a tab to view your dev server or any web page from this desktop."
            action={{ label: "Open localhost:3000", variant: "primary", onPress: openNewTab }}
          />
        ) : error ? (
          <EmptyState title="Stream unavailable" message={error} />
        ) : frame ? (
          <Image
            source={{ uri: `data:image/jpeg;base64,${frame.data}` }}
            style={styles.frameImage}
            resizeMode="contain"
            fadeDuration={0}
          />
        ) : (
          <View style={styles.loading}>
            <ActivityIndicator color={palette.accent} />
            <Text style={[type.meta, { color: palette.muted, marginTop: space.sm }]}>Connecting to tab stream…</Text>
          </View>
        )}
      </View>

      {/* Optional remote keyboard input bar */}
      {showKeyboardBar && activeTab ? (
        <View style={[styles.keyboardBar, { backgroundColor: palette.surface, borderTopColor: palette.border }]}>
          <TextInput
            value={textDraft}
            onChangeText={setTextDraft}
            onSubmitEditing={sendText}
            placeholder="Type into the focused field…"
            placeholderTextColor={palette.dim}
            returnKeyType="send"
            style={[
              styles.keyInput,
              { color: palette.text, backgroundColor: palette.well, borderColor: palette.border },
            ]}
          />
          <Button label="Send" variant="primary" onPress={sendText} disabled={!textDraft} />
          <Button label="Enter" variant="secondary" onPress={() => sendKey("Enter")} />
          <Button label="⌫" accessibilityLabel="Backspace" variant="secondary" onPress={() => sendKey("Backspace")} />
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  iconBtn: { width: TAP, height: TAP, alignItems: "center", justifyContent: "center" },
  tabStrip: { maxHeight: 44, borderBottomWidth: StyleSheet.hairlineWidth },
  tabStripContent: { paddingHorizontal: space.sm, gap: space.xs, alignItems: "center" },
  tabChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
    paddingHorizontal: space.sm,
    paddingVertical: 6,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: 190,
  },
  tabLabel: { ...type.caption, flexShrink: 1 },
  toolbar: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: space.xs,
    paddingVertical: space.xs,
    gap: space.xs,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  navBtn: { width: 36, height: 36, alignItems: "center", justifyContent: "center" },
  disabled: { opacity: 0.35 },
  urlInput: {
    flex: 1,
    height: 36,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: space.sm,
    fontFamily: mono,
    fontSize: type.meta.fontSize,
  },
  localBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  stage: { flex: 1, backgroundColor: "#111" },
  frameImage: { width: "100%", height: "100%" },
  loading: { flex: 1, alignItems: "center", justifyContent: "center" },
  keyboardBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
    padding: space.sm,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  keyInput: {
    flex: 1,
    height: 38,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: space.sm,
    fontSize: type.footnote.fontSize,
  },
});
