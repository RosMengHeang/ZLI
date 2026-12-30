import { BrowserTabId, type BrowserTabProjection, type BrowserViewport, worktreeDevServers } from "@zli-v2/contracts";
import type { BrowserInputEvent } from "@zli-v2/remote-protocol";
import { type ComponentRef, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useLink, useQuietProjection, useQuietSnapshot } from "../LinkContext.js";
import { addressHost, loadFailure, type Size, sameAddress, textParts, typedChange } from "../lib/browserView.js";
import { isLoopbackUrl, normalizeLoopbackUrl } from "../lib/previewTunnel.js";
import { useNavigation } from "../navigation.js";
import { GUTTER, radius, space, TAP, type, usePalette } from "../theme.js";
import { BrowserBar } from "../ui/BrowserBar.js";
import {
  AboveKeyboard,
  Button,
  EmptyState,
  Header,
  IconButton,
  Sheet,
  SheetOption,
  Tappable,
} from "../ui/components.js";
import { useKeyboardOpen } from "../ui/keyboard.js";
import { openWebLink } from "../ui/Links.js";
import { StreamedPage } from "../ui/StreamedPage.js";

type Typing = { readonly id: number; readonly secret: boolean };

/** A desktop browser tab on the phone: its live picture, with taps, scrolls and typing sent back to it. */
export function BrowserScreen({
  worktreeId,
  threadId,
  browserTabId,
  initialUrl,
}: {
  worktreeId: string;
  threadId?: string;
  browserTabId?: string;
  initialUrl?: string;
}) {
  const link = useLink();
  const snapshot = useQuietSnapshot();
  const projection = useQuietProjection();
  const navigation = useNavigation();
  const palette = usePalette();
  const insets = useSafeAreaInsets();

  const online = snapshot.state.kind === "online";
  const { browser: supported, browserPhone, previewTunnel } = snapshot.capabilities;
  const worktree = projection?.worktrees.find((entry) => entry.worktreeId === worktreeId)?.worktreeId;

  /** Missing until the desktop has listed them. */
  const [tabs, setTabs] = useState<BrowserTabProjection[]>();
  const [selected, setSelected] = useState<string | undefined>(browserTabId);
  /** The tabs there were when the phone asked for another, so the new one is known when it comes. */
  const opening = useRef<ReadonlySet<string> | undefined>(undefined);
  const [waiting, setWaiting] = useState(false);
  /** The phone just connected, so the next list says whether a page asked for before that still opened. */
  const relisting = useRef(false);
  const wantedUrl = useRef(initialUrl);
  const [error, setError] = useState<string>();
  /** Tabs laid out for this phone. The desktop puts their size back when the phone stops watching. */
  const [fitted, setFitted] = useState<ReadonlySet<string>>(new Set());
  const [pageSize, setPageSize] = useState<Size>();
  const [full, setFull] = useState<Size>();
  const [typing, setTyping] = useState<Typing>();
  /** Whether the field last tapped on the page is a password, for typing opened again from the menu. */
  const secretField = useRef(false);
  const [sheet, setSheet] = useState<"tabs" | "menu">();
  const [attempt, setAttempt] = useState(0);

  const tab = tabs?.find((entry) => entry.browserTabId === selected) ?? tabs?.[0];
  const tabId = tab?.browserTabId;
  const tabIdRef = useRef(tabId);
  tabIdRef.current = tabId;
  const isFitted = tabId !== undefined && fitted.has(tabId);

  const open = useCallback(
    (url: string) => {
      if (!worktree) return;
      setError(undefined);
      setSheet(undefined);
      setWaiting(true);
      opening.current = new Set(tabsRef.current?.map((entry) => entry.browserTabId));
      link.sendControl({ type: "gateway.browser.open", worktreeId: worktree, url });
    },
    [link, worktree],
  );
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;

  useEffect(
    () =>
      link.subscribeControl((message) => {
        if (message.type === "gateway.browser.tabs") {
          const known = opening.current;
          const added = known && message.tabs.find((entry) => !known.has(entry.browserTabId));
          const missed = relisting.current && !added;
          relisting.current = false;
          setTabs(message.tabs);
          if (missed) {
            opening.current = undefined;
            setWaiting(false);
          }
          if (added) {
            opening.current = undefined;
            setWaiting(false);
            setSelected(added.browserTabId);
            // Nobody at the desktop chose a size for this tab, so it starts out readable here.
            setFitted((current) => new Set(current).add(added.browserTabId));
          }
        } else if (message.type === "gateway.browser.error") {
          if (message.browserTabId && message.browserTabId !== tabIdRef.current) return;
          opening.current = undefined;
          setWaiting(false);
          setError(message.message);
        } else if (message.type === "gateway.browser.focus" && message.browserTabId === tabIdRef.current) {
          secretField.current = message.secret;
          setTyping((current) =>
            message.editable ? { id: (current?.id ?? 0) + 1, secret: message.secret } : undefined,
          );
        }
      }),
    [link],
  );

  // Said for every frame, also while an error covers the page, or the desktop would wait for it and send no more.
  useEffect(() => {
    if (!browserPhone) return;
    return link.subscribeControl((message) => {
      if (message.type === "gateway.browser.frame")
        link.sendControl({ type: "gateway.browser.received", browserTabId: message.browserTabId });
    });
  }, [link, browserPhone]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new connection has to ask again.
  useEffect(() => {
    if (!online || !supported || !worktree) return;
    relisting.current = true;
    link.sendControl({ type: "gateway.browser.list", worktreeId: worktree });
  }, [link, online, supported, worktree, snapshot.generation]);

  // The page this screen was opened for: the tab that already shows it, or a new one. Only once, not on a reconnect.
  useEffect(() => {
    const url = wantedUrl.current;
    if (!tabs || !url) return;
    wantedUrl.current = undefined;
    const there = tabs.find((entry) => sameAddress(entry.url, url));
    if (there) setSelected(there.browserTabId);
    else open(url);
  }, [tabs, open]);

  const ready = online && supported && full !== undefined;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new connection or a retry starts the stream again.
  useEffect(() => {
    if (!ready || !tabId || !full) return;
    setError(undefined);
    setTyping(undefined);
    secretField.current = false;
    setPageSize(undefined);
    link.sendControl({
      type: "gateway.browser.subscribe",
      browserTabId: tabId,
      maxWidth: Math.min(1280, Math.max(360, Math.round(full.width * 2))),
      maxHeight: Math.min(1920, Math.max(480, Math.round(full.height * 2))),
      quality: 70,
      paced: true,
    });
    return () => {
      link.sendControl({ type: "gateway.browser.unsubscribe", browserTabId: tabId });
    };
  }, [link, ready, tabId, snapshot.generation, attempt]);

  // After the subscribe above, since the desktop only fits a page the phone watches. Turning the phone fits it again.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new connection or a retry has to fit the page again.
  useEffect(() => {
    if (!ready || !browserPhone || !tabId || !full || !isFitted) return;
    link.sendControl({ type: "gateway.browser.fit", browserTabId: tabId, viewport: phoneViewport(full) });
  }, [link, ready, browserPhone, tabId, isFitted, full, snapshot.generation, attempt]);

  const setFit = (on: boolean) => {
    if (!tabId) return;
    setSheet(undefined);
    setFitted((current) => {
      const next = new Set(current);
      if (on) next.add(tabId);
      else next.delete(tabId);
      return next;
    });
    if (!on) link.sendControl({ type: "gateway.browser.fit", browserTabId: tabId, viewport: null });
  };

  const input = useCallback(
    (event: BrowserInputEvent) => {
      if (tabId) link.sendControl({ type: "gateway.browser.input", browserTabId: tabId, event });
    },
    [link, tabId],
  );
  const press = (key: string) => {
    input({ kind: "keyDown", key });
    input({ kind: "keyUp", key });
  };
  const nav = (action: "back" | "forward" | "reload" | "stop") => {
    setSheet(undefined);
    setError(undefined);
    if (tabId) link.sendControl({ type: "gateway.browser.nav", browserTabId: tabId, action });
  };
  const go = (url: string) => {
    if (!tabId) return open(url);
    setError(undefined);
    link.sendControl({ type: "gateway.browser.navigate", browserTabId: tabId, url });
  };

  const servers = useMemo(
    () => worktreeDevServers(projection?.devServers, worktreeId),
    [projection?.devServers, worktreeId],
  );

  if (!online || !supported) {
    return (
      <View style={[styles.root, { backgroundColor: palette.canvas }]}>
        <Header title="Browser" onBack={navigation.back} />
        <EmptyState
          icon="globe"
          title={online ? "Update ZLI on your desktop" : `Not connected to ${snapshot.pairing.desktopName}`}
          message={
            online
              ? "This desktop is too old to show its browser on a phone."
              : "The page comes back when the phone reaches your desktop again."
          }
        />
      </View>
    );
  }

  const server = servers[0];
  const local = tab && isLoopbackUrl(tab.url);
  // The error outlives the "crashed" status, which ends as soon as the tab stops trying.
  const failed =
    tab && tab.status !== "loading" && (tab.loadError || tab.status === "crashed")
      ? loadFailure(tab.url, tab.loadError ?? "The page stopped working.")
      : undefined;
  // A page laid out for a wide window is too small to read here, so the way out of that is in plain sight.
  const wide = tab && browserPhone && !failed && !isFitted && pageSize && full && pageSize.width > full.width * 1.5;

  return (
    <AboveKeyboard>
      <BrowserBar
        key={tabId ?? "none"}
        url={tab?.url ?? ""}
        loading={tab?.status === "loading"}
        onClose={navigation.back}
        onBack={tab && tab.canGoBack !== false ? () => nav("back") : undefined}
        onReload={tab ? () => nav("reload") : undefined}
        onStop={() => nav("stop")}
        onOpen={go}
      >
        {tabs?.length ? <TabsButton count={tabs.length} onPress={() => setSheet("tabs")} /> : null}
        {tab ? <IconButton icon="more" label="Page options" variant="plain" onPress={() => setSheet("menu")} /> : null}
      </BrowserBar>
      {wide ? (
        <View style={[styles.wide, { borderColor: palette.separator }]}>
          <Text style={[styles.wideText, { color: palette.muted }]}>Showing the desktop size</Text>
          <Button label="Fit to phone" icon="smartphone" onPress={() => setFit(true)} />
        </View>
      ) : null}
      <View
        style={[styles.root, { backgroundColor: palette.canvas }]}
        onLayout={({ nativeEvent: { layout } }) =>
          setFull((current) =>
            // The keyboard makes the room shorter for a while, which must not start the stream again.
            current?.width === layout.width && current.height >= layout.height
              ? current
              : { width: layout.width, height: layout.height },
          )
        }
      >
        {waiting || !tabs ? (
          <EmptyState busy title={waiting ? "Opening the page" : "Looking for open tabs"} />
        ) : error ? (
          <EmptyState
            icon="alert"
            title="The page cannot be shown"
            message={error}
            action={{
              label: "Try again",
              variant: "primary",
              onPress: () => {
                setError(undefined);
                setAttempt((value) => value + 1);
              },
            }}
          />
        ) : !tab ? (
          <View style={styles.none}>
            <EmptyState
              icon="globe"
              title="No page is open"
              message={
                server
                  ? "Open a server that is running for this chat, or enter an address above."
                  : "Enter an address above. It opens on your desktop and shows here."
              }
              action={server && { label: `Open ${addressHost(server.url)}`, onPress: () => open(server.url) }}
            />
            {servers.slice(1, 4).map((server) => (
              <Button
                key={server.url}
                label={`Open ${addressHost(server.url)}`}
                icon="globe"
                onPress={() => open(server.url)}
              />
            ))}
          </View>
        ) : (
          <>
            {/* It stays under a failure, so the page shows at once when it loads after all. */}
            <View
              style={styles.root}
              accessibilityElementsHidden={failed !== undefined}
              importantForAccessibility={failed ? "no-hide-descendants" : "auto"}
            >
              <StreamedPage
                key={`${tab.browserTabId}:${snapshot.generation}:${attempt}`}
                tabId={tab.browserTabId}
                full={full}
                onInput={input}
                onSize={setPageSize}
              />
            </View>
            {failed ? (
              <View style={[StyleSheet.absoluteFill, { backgroundColor: palette.canvas }]}>
                <EmptyState
                  icon="alert"
                  title="The page did not load"
                  message={failed}
                  action={{ label: "Try again", variant: "primary", onPress: () => go(tab.url) }}
                />
              </View>
            ) : null}
          </>
        )}
      </View>
      {typing && tab ? (
        <TypeBar
          key={typing.id}
          secret={typing.secret}
          onType={({ erase, text }) => {
            for (let count = 0; count < erase; count += 1) press("Backspace");
            for (const part of textParts(text)) input({ kind: "text", text: part });
          }}
          onKey={press}
          onClose={() => setTyping(undefined)}
        />
      ) : (
        <View style={{ height: insets.bottom }} />
      )}

      <Sheet
        visible={sheet === "tabs"}
        title="Tabs"
        subtitle="Open in this chat's folder on your desktop"
        onClose={() => setSheet(undefined)}
      >
        <ScrollView style={styles.tabs}>
          {tabs?.map((entry) => (
            <View key={entry.browserTabId} style={styles.tabRow}>
              <View style={styles.tabOption}>
                <SheetOption
                  label={entry.title || addressHost(entry.url) || "New tab"}
                  description={addressHost(entry.url)}
                  checked={entry.browserTabId === tabId}
                  onPress={() => {
                    setSelected(entry.browserTabId);
                    setSheet(undefined);
                  }}
                />
              </View>
              <IconButton
                icon="x"
                label={`Close ${entry.title || addressHost(entry.url) || "tab"}`}
                variant="plain"
                onPress={() => link.sendControl({ type: "gateway.browser.close", browserTabId: entry.browserTabId })}
              />
            </View>
          ))}
        </ScrollView>
        <SheetOption icon="plus" label="New tab" onPress={() => open(server?.url ?? "about:blank")} />
      </Sheet>

      <Sheet
        visible={sheet === "menu"}
        title={tab?.title || addressHost(tab?.url ?? "") || "Page"}
        onClose={() => setSheet(undefined)}
      >
        {browserPhone ? (
          <SheetOption
            icon={isFitted ? "monitor" : "smartphone"}
            label={isFitted ? "Use the desktop size" : "Fit to phone"}
            description={
              isFitted ? "Shows the page as wide as on your desktop" : "Also changes the desktop's tab while you watch"
            }
            onPress={() => setFit(!isFitted)}
          />
        ) : null}
        {local && previewTunnel ? (
          <SheetOption
            icon="maximize"
            label="Open on this phone"
            description="Runs the page here, for the smoothest scrolling"
            onPress={() => {
              setSheet(undefined);
              navigation.push({
                name: "localPreview",
                url: normalizeLoopbackUrl(tab.url),
                worktreeId,
                ...(threadId ? { threadId } : {}),
              });
            }}
          />
        ) : null}
        {tab && !local && /^https?:/iu.test(tab.url) ? (
          <SheetOption
            icon="external"
            label="Open in this phone's browser"
            onPress={() => {
              setSheet(undefined);
              openWebLink(tab.url);
            }}
          />
        ) : null}
        <SheetOption
          icon="pencil"
          label="Type on the page"
          description="Tap a field on the page first"
          onPress={() => {
            setSheet(undefined);
            setTyping((current) => ({ id: (current?.id ?? 0) + 1, secret: secretField.current }));
          }}
        />
        {tab?.canGoForward ? <SheetOption icon="arrowRight" label="Next page" onPress={() => nav("forward")} /> : null}
        <SheetOption
          icon="trash"
          label="Close tab"
          tone="danger"
          onPress={() => {
            setSheet(undefined);
            if (tabId) link.sendControl({ type: "gateway.browser.close", browserTabId: BrowserTabId.parse(tabId) });
          }}
        />
      </Sheet>
    </AboveKeyboard>
  );
}

function TabsButton({ count, onPress }: { count: number; onPress: () => void }) {
  const palette = usePalette();
  return (
    <Tappable
      accessibilityRole="button"
      accessibilityLabel={count === 1 ? "1 tab open" : `${count} tabs open`}
      focusRadius={TAP / 2}
      onPress={onPress}
      style={styles.tabsButton}
    >
      <View style={[styles.tabsCount, { borderColor: palette.text }]}>
        <Text style={[styles.tabsNumber, { color: palette.text }]} maxFontSizeMultiplier={1.2}>
          {count > 99 ? "99" : count}
        </Text>
      </View>
    </Tappable>
  );
}

/** What is typed here goes to the page's field letter by letter. */
function TypeBar({
  secret,
  onType,
  onKey,
  onClose,
}: {
  secret: boolean;
  onType: (change: { erase: number; text: string }) => void;
  onKey: (key: string) => void;
  onClose: () => void;
}) {
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const keyboardOpen = useKeyboardOpen();
  const field = useRef<ComponentRef<typeof TextInput>>(null);
  // Fast typing changes the text again before the screen draws, so what the page was sent is not kept in state.
  const sent = useRef("");
  return (
    <View
      style={[
        styles.typeBar,
        { backgroundColor: palette.canvas, borderColor: palette.separator },
        { paddingBottom: (keyboardOpen ? 0 : insets.bottom) + space.xs },
      ]}
    >
      <TextInput
        ref={field}
        accessibilityLabel="Text for the page"
        autoFocus
        secureTextEntry={secret}
        autoCapitalize="none"
        autoCorrect={!secret}
        onChangeText={(text) => {
          const change = typedChange(sent.current, text);
          sent.current = text;
          onType(change);
        }}
        onKeyPress={({ nativeEvent }) => {
          // The page's field can hold text from before, which this one does not show.
          if (nativeEvent.key === "Backspace" && sent.current === "") onKey("Backspace");
        }}
        onSubmitEditing={() => {
          onKey("Enter");
          sent.current = "";
          field.current?.clear();
        }}
        submitBehavior="submit"
        returnKeyType="go"
        placeholder={secret ? "Password for the page" : "Type on the page"}
        placeholderTextColor={palette.dim}
        selectionColor={palette.accent}
        cursorColor={palette.accent}
        style={[
          styles.typeField,
          { color: palette.text, backgroundColor: palette.surface, borderColor: palette.border },
        ]}
      />
      <Button label="Done" variant="quiet" onPress={onClose} />
    </View>
  );
}

/** The phone's own page size. The scale makes the page pick the sharper of its images. */
function phoneViewport({ width, height }: Size): BrowserViewport {
  const side = (value: number) => Math.min(4_000, Math.max(200, Math.round(value)));
  return { width: side(width), height: side(height), deviceScaleFactor: 2, mobile: true };
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  none: { flex: 1, justifyContent: "center", alignItems: "center", gap: space.sm, paddingHorizontal: GUTTER },
  wide: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    paddingHorizontal: GUTTER,
    paddingBottom: space.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  wideText: { ...type.meta, flex: 1 },
  tabs: { flexGrow: 0, maxHeight: 360 },
  tabRow: { flexDirection: "row", alignItems: "center" },
  tabOption: { flex: 1, minWidth: 0 },
  tabsButton: { width: TAP, height: TAP, alignItems: "center", justifyContent: "center" },
  tabsCount: {
    minWidth: 20,
    height: 20,
    paddingHorizontal: 3,
    borderWidth: 1.5,
    borderRadius: 6,
    alignItems: "center",
    justifyContent: "center",
  },
  tabsNumber: { ...type.micro, fontWeight: "600" },
  typeBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
    paddingLeft: GUTTER,
    paddingRight: space.xs,
    paddingTop: space.xs,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  typeField: {
    flex: 1,
    minHeight: TAP,
    borderRadius: radius.round,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: space.lg,
    paddingVertical: 0,
    ...type.body,
    lineHeight: undefined,
  },
});
