import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, StyleSheet, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useLink, useQuietSnapshot } from "../LinkContext.js";
import {
  attachPreviewTunnelBridge,
  getPreviewTunnelModule,
  getTunnelWebView,
  normalizeLoopbackUrl,
  type TunnelErrorInfo,
} from "../lib/previewTunnel.js";
import { useNavigation } from "../navigation.js";
import { mono, radius, space, type, usePalette } from "../theme.js";
import { EmptyState, Header, Tappable } from "../ui/components.js";
import { Icon } from "../ui/Icon.js";

/**
 * Renders a desktop host's localhost dev server natively inside the phone's WebView by tunneling
 * loopback TCP traffic through a local in-app SOCKS5 listener over the encrypted mobile gateway.
 */
export function LocalPreviewScreen({
  url: initialUrl,
  worktreeId,
  threadId,
}: {
  url: string;
  worktreeId?: string;
  threadId?: string;
}) {
  const link = useLink();
  const snapshot = useQuietSnapshot();
  const navigation = useNavigation();
  const palette = usePalette();
  const insets = useSafeAreaInsets();

  const normalizedInitial = normalizeLoopbackUrl(initialUrl);
  const [currentUrl, setCurrentUrl] = useState(normalizedInitial);
  const [urlDraft, setUrlDraft] = useState(normalizedInitial);
  const [editingUrl, setEditingUrl] = useState(false);
  const [title, setTitle] = useState("");
  const [canGoBack, setCanGoBack] = useState(false);
  const [canGoForward, setCanGoForward] = useState(false);
  const [loading, setLoading] = useState(true);
  const [socksPort, setSocksPort] = useState<number | undefined>(undefined);
  const [tunnelError, setTunnelError] = useState<TunnelErrorInfo | undefined>(undefined);
  const [loadError, setLoadError] = useState<string | undefined>(undefined);
  const [navCommand, setNavCommand] = useState<{ id: number; action: "back" | "forward" | "reload" } | undefined>(
    undefined,
  );
  const navIdRef = useRef(1);

  const nativeModule = getPreviewTunnelModule();
  const TunnelWebView = getTunnelWebView();
  const online = snapshot.state.kind === "online";
  const desktopName = snapshot.pairing.desktopName;

  useEffect(() => {
    void snapshot.generation;
    if (!nativeModule || !online) return;
    let cancelled = false;
    const detachBridge = attachPreviewTunnelBridge({
      nativeModule,
      transport: link,
      onTunnelError: (info) => setTunnelError(info),
    });

    void nativeModule
      .startListener()
      .then(({ port }) => {
        if (!cancelled) setSocksPort(port);
      })
      .catch((error: unknown) => {
        if (!cancelled) setLoadError(error instanceof Error ? error.message : String(error));
      });

    return () => {
      cancelled = true;
      detachBridge();
      void nativeModule.stopListener().catch(() => undefined);
      setSocksPort(undefined);
    };
  }, [nativeModule, link, online, snapshot.generation]);

  const submitUrl = () => {
    setEditingUrl(false);
    let next = urlDraft.trim();
    if (!next) return;
    if (!/^https?:\/\//iu.test(next)) next = `http://${next}`;
    const normalized = normalizeLoopbackUrl(next);
    setTunnelError(undefined);
    setLoadError(undefined);
    setCurrentUrl(normalized);
    setUrlDraft(normalized);
  };

  const triggerNav = (action: "back" | "forward" | "reload") => {
    setTunnelError(undefined);
    setLoadError(undefined);
    setNavCommand({ id: navIdRef.current++, action });
  };

  if (!nativeModule || !TunnelWebView) {
    return (
      <View style={[styles.root, { backgroundColor: palette.canvas }]}>
        <Header title="Local preview" onBack={navigation.back} />
        <EmptyState
          title="Native preview build required"
          message="Open on this device requires a native ZLI Remote build with the zli-preview-tunnel module. Use the streamed browser tab instead."
          {...(worktreeId
            ? {
                action: {
                  label: "Open streamed tab",
                  variant: "primary" as const,
                  onPress: () =>
                    navigation.replace({
                      name: "browser",
                      worktreeId,
                      initialUrl: normalizedInitial,
                      ...(threadId ? { threadId } : {}),
                    }),
                },
              }
            : {})}
        />
      </View>
    );
  }

  if (!online) {
    return (
      <View style={[styles.root, { backgroundColor: palette.canvas }]}>
        <Header title="Local preview" onBack={navigation.back} />
        <EmptyState title={`Not connected to ${desktopName}`} message="Reconnect to reach localhost on your desktop." />
      </View>
    );
  }

  const errorHeadline =
    tunnelError?.reason === "disabled"
      ? "Preview tunnel is turned off"
      : tunnelError?.reason === "port-refused"
        ? `Can't reach localhost:${tunnelError.port}`
        : loadError
          ? "Page could not load"
          : undefined;

  const errorDetail =
    tunnelError?.reason === "disabled"
      ? `Turn on Preview tunnel in Settings → Phone access on ${desktopName}, or use the streamed browser tab.`
      : tunnelError?.reason === "port-refused"
        ? `Nothing is listening on port ${tunnelError.port} on ${desktopName}. Start the dev server and try again.`
        : loadError;

  return (
    <View style={[styles.root, { backgroundColor: palette.canvas, paddingBottom: insets.bottom }]}>
      <Header title={title || "Local preview"} subtitle={`Tunneled from ${desktopName}`} onBack={navigation.back} />

      <View style={[styles.toolbar, { borderBottomColor: palette.border, backgroundColor: palette.surface }]}>
        <Tappable
          accessibilityRole="button"
          accessibilityLabel="Back"
          disabled={!canGoBack}
          onPress={() => triggerNav("back")}
          style={[styles.navBtn, !canGoBack && styles.disabled]}
        >
          <Icon name="arrowLeft" size={18} color={palette.text} />
        </Tappable>
        <Tappable
          accessibilityRole="button"
          accessibilityLabel="Forward"
          disabled={!canGoForward}
          onPress={() => triggerNav("forward")}
          style={[styles.navBtn, !canGoForward && styles.disabled]}
        >
          <Icon name="arrowRight" size={18} color={palette.text} />
        </Tappable>
        <Tappable
          accessibilityRole="button"
          accessibilityLabel="Reload"
          onPress={() => triggerNav("reload")}
          style={styles.navBtn}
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
          style={[
            styles.urlInput,
            {
              color: palette.text,
              backgroundColor: palette.well,
              borderColor: editingUrl ? palette.accent : palette.border,
            },
          ]}
        />
      </View>

      <View style={styles.stage}>
        {errorHeadline ? (
          <EmptyState
            title={errorHeadline}
            message={errorDetail ?? "Try reloading the page."}
            action={{ label: "Try again", variant: "primary", onPress: () => triggerNav("reload") }}
          />
        ) : socksPort ? (
          <>
            <TunnelWebView
              style={styles.webview}
              url={currentUrl}
              socksPort={socksPort}
              {...(navCommand ? { navCommand } : {})}
              onNavigationStateChange={(event) => {
                const nav = event.nativeEvent;
                setTitle(nav.title);
                setCanGoBack(nav.canGoBack);
                setCanGoForward(nav.canGoForward);
                setLoading(nav.loading);
                if (!editingUrl && nav.url) setUrlDraft(nav.url);
              }}
              onLoadError={(event) => {
                setLoading(false);
                setLoadError(event.nativeEvent.message);
              }}
            />
            {loading ? (
              <View style={styles.loadingPill} pointerEvents="none">
                <ActivityIndicator size="small" color={palette.accent} />
              </View>
            ) : null}
          </>
        ) : (
          <View style={styles.loading}>
            <ActivityIndicator color={palette.accent} />
            <Text style={[type.meta, { color: palette.muted, marginTop: space.sm }]}>Starting preview tunnel…</Text>
          </View>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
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
  stage: { flex: 1 },
  webview: { flex: 1 },
  loading: { flex: 1, alignItems: "center", justifyContent: "center" },
  loadingPill: {
    position: "absolute",
    top: space.sm,
    right: space.sm,
    padding: space.xs,
    borderRadius: radius.round,
    backgroundColor: "rgba(0,0,0,0.45)",
  },
});
