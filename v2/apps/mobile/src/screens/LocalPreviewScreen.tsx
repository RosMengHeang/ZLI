import { useEffect, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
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
import { usePalette } from "../theme.js";
import { BrowserBar } from "../ui/BrowserBar.js";
import { EmptyState, Header, IconButton } from "../ui/components.js";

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
  const [pageUrl, setPageUrl] = useState(normalizedInitial);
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

  const openUrl = (next: string) => {
    const normalized = normalizeLoopbackUrl(next);
    setTunnelError(undefined);
    setLoadError(undefined);
    setCurrentUrl(normalized);
    setPageUrl(normalized);
  };

  const triggerNav = (action: "back" | "forward" | "reload") => {
    setTunnelError(undefined);
    setLoadError(undefined);
    setNavCommand({ id: navIdRef.current++, action });
  };

  if (!nativeModule || !TunnelWebView) {
    return (
      <View style={[styles.root, { backgroundColor: palette.canvas }]}>
        <Header title="Page" onBack={navigation.back} />
        <EmptyState
          title="This app cannot run the page itself"
          message="Install the full ZLI Remote app for that. Until then, watch the page from your desktop."
          {...(worktreeId
            ? {
                action: {
                  label: "Show the desktop's page",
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
        <Header title="Page" onBack={navigation.back} />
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
      ? `Turn on Preview tunnel in Settings, Phone access on ${desktopName}, then try again.`
      : tunnelError?.reason === "port-refused"
        ? `Nothing is listening on port ${tunnelError.port} on ${desktopName}. Start the dev server and try again.`
        : loadError;

  return (
    <View style={[styles.root, { backgroundColor: palette.canvas, paddingBottom: insets.bottom }]}>
      <BrowserBar
        url={pageUrl}
        loading={loading && !errorHeadline}
        onClose={navigation.back}
        onBack={canGoBack ? () => triggerNav("back") : undefined}
        onReload={() => triggerNav("reload")}
        onOpen={openUrl}
      >
        {canGoForward ? (
          <IconButton icon="arrowRight" label="Next page" variant="plain" onPress={() => triggerNav("forward")} />
        ) : null}
      </BrowserBar>

      <View style={styles.stage}>
        {errorHeadline ? (
          <EmptyState
            title={errorHeadline}
            message={errorDetail ?? "Try reloading the page."}
            action={{ label: "Try again", variant: "primary", onPress: () => triggerNav("reload") }}
          />
        ) : socksPort ? (
          <TunnelWebView
            style={styles.webview}
            url={currentUrl}
            socksPort={socksPort}
            {...(navCommand ? { navCommand } : {})}
            onNavigationStateChange={(event) => {
              const nav = event.nativeEvent;
              setCanGoBack(nav.canGoBack);
              setCanGoForward(nav.canGoForward);
              setLoading(nav.loading);
              if (nav.url) setPageUrl(nav.url);
            }}
            onLoadError={(event) => {
              setLoading(false);
              setLoadError(event.nativeEvent.message);
            }}
          />
        ) : (
          <EmptyState busy title="Starting the preview" />
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  stage: { flex: 1 },
  webview: { flex: 1 },
});
