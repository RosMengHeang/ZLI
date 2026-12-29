import type { BrowserTabId } from "@zli-v2/contracts";
import type { BrowserInputEvent } from "@zli-v2/remote-protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Animated, Image, PanResponder, StyleSheet, View } from "react-native";

import { useLink } from "../LinkContext.js";
import { coast, type Placed, type Point, pagePoint, placePage, type Size } from "../lib/browserView.js";
import { usePalette } from "../theme.js";
import { EmptyState } from "./components.js";

/** `filled` is the part of the picture the page takes up, from its top left. */
type Frame = Size & { readonly key: number; readonly uri: string; readonly filled: number };

/** Scrolls go out this often. The page's picture comes slower, so more would only cost battery. */
const SCROLL_MS = 32;
/** A finger that moved less than this tapped. */
const TAP_SLOP = 8;

/**
 * A desktop tab's live picture, and the fingers on it. It keeps the frames to itself, so a new one does not draw the
 * rest of the screen again.
 */
export function StreamedPage({
  tabId,
  paced,
  full,
  onInput,
  onSize,
}: {
  tabId: BrowserTabId;
  paced: boolean;
  /** The room without the keyboard, once known. */
  full: Size | undefined;
  onInput: (event: BrowserInputEvent) => void;
  onSize: (size: Size) => void;
}) {
  const link = useLink();
  const palette = usePalette();
  const [room, setRoom] = useState<Size>();
  // The next picture loads over the one showing. Swapping one picture's source would flash the page's ground.
  const [shown, setShown] = useState<Frame>();
  const [next, setNext] = useState<Frame>();
  const [focus, setFocus] = useState<Point>();
  const [touched, setTouched] = useState<Point>();
  const mark = useRef(new Animated.Value(0)).current;

  /** The newest frame that came while another was loading, so a fast page never keeps every picture from showing. */
  const queue = useRef<{ loading: boolean; newest: Frame | undefined }>({ loading: false, newest: undefined });
  const load = useCallback((frame: Frame) => {
    if (queue.current.loading) queue.current.newest = frame;
    else {
      queue.current.loading = true;
      setNext(frame);
    }
  }, []);
  const settle = (frame: Frame, loaded: boolean) => {
    if (frame !== next || !queue.current.loading) return;
    const { newest } = queue.current;
    queue.current = { loading: false, newest: undefined };
    if (loaded) setShown(frame);
    if (newest) load(newest);
  };

  useEffect(() => {
    let key = 0;
    let size = "";
    return link.subscribeControl((message) => {
      if (message.type !== "gateway.browser.frame") return;
      // Said for every frame, also one from a tab just left, or the desktop would wait for it.
      if (paced) link.sendControl({ type: "gateway.browser.received", browserTabId: message.browserTabId });
      if (message.browserTabId !== tabId) return;
      key += 1;
      const { width, height } = message;
      load({ key, uri: `data:image/jpeg;base64,${message.data}`, width, height, filled: message.filled ?? 1 });
      if (size === `${width}x${height}`) return;
      size = `${width}x${height}`;
      onSize({ width, height });
    });
  }, [link, paced, tabId, onSize, load]);

  const placed = shown && room ? placePage(shown, room, full ?? room, focus) : undefined;
  const now = useRef<{ page: Size | undefined; placed: Placed | undefined }>({ page: undefined, placed: undefined });
  now.current = { page: shown, placed };
  const input = useRef(onInput);
  input.current = onInput;

  const touch = useMemo(() => {
    let from: Point | undefined;
    let sentAt = 0;
    let last = { x: 0, y: 0 };
    let moved = false;
    let glide: ReturnType<typeof setInterval> | undefined;
    const stop = () => {
      clearInterval(glide);
      glide = undefined;
    };
    /** Moves the page by a distance on the phone's screen, so it stays under the finger. */
    const scroll = (dx: number, dy: number) => {
      const scale = now.current.placed?.scale;
      if (!from || !scale) return;
      input.current({ kind: "wheel", ...from, deltaX: clamp(-dx / scale), deltaY: clamp(-dy / scale) });
    };
    const pan = PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderGrant: (event) => {
        // A finger on a page still gliding only stops it.
        moved = glide !== undefined;
        stop();
        const { page, placed: at } = now.current;
        const finger = { x: event.nativeEvent.locationX, y: event.nativeEvent.locationY };
        from = page && at ? pagePoint(finger, page, at) : undefined;
        last = { x: 0, y: 0 };
        sentAt = 0;
      },
      onPanResponderMove: (event, { dx, dy }) => {
        if (!moved && Math.hypot(dx, dy) < TAP_SLOP) return;
        moved = true;
        if (event.nativeEvent.timestamp - sentAt < SCROLL_MS) return;
        sentAt = event.nativeEvent.timestamp;
        scroll(dx - last.x, dy - last.y);
        last = { x: dx, y: dy };
      },
      onPanResponderRelease: (event, { dx, dy, vx, vy }) => {
        if (!from) return;
        if (!moved) {
          const click = { ...from, button: "left", clickCount: 1 } as const;
          input.current({ kind: "mouseDown", ...click });
          input.current({ kind: "mouseUp", ...click });
          setFocus(from);
          setTouched({ x: event.nativeEvent.locationX, y: event.nativeEvent.locationY });
          mark.setValue(0.35);
          Animated.timing(mark, { toValue: 0, duration: 350, useNativeDriver: true }).start();
          return;
        }
        if (dx !== last.x || dy !== last.y) scroll(dx - last.x, dy - last.y);
        // A page mostly goes one way, so a slightly slanted flick does not drift sideways.
        let speed = Math.abs(vy) >= Math.abs(vx) ? { x: 0, y: vy } : { x: vx, y: 0 };
        glide = setInterval(() => {
          speed = { x: coast(speed.x, SCROLL_MS), y: coast(speed.y, SCROLL_MS) };
          if (speed.x === 0 && speed.y === 0) return stop();
          scroll(speed.x * SCROLL_MS, speed.y * SCROLL_MS);
        }, SCROLL_MS);
      },
    });
    return { handlers: pan.panHandlers, stop };
  }, [mark]);
  useEffect(() => touch.stop, [touch]);

  const place = (frame: Frame) => {
    if (!room) return styles.unseen;
    const { scale, left, top } = placePage(frame, room, full ?? room, focus);
    return { left, top, width: frame.width * scale, height: frame.height * scale };
  };
  return (
    <View
      accessible
      accessibilityLabel="The page on your desktop. Drag to scroll and tap to click."
      style={styles.room}
      onLayout={({ nativeEvent: { layout } }) => setRoom({ width: layout.width, height: layout.height })}
      {...touch.handlers}
    >
      {[shown, next === shown ? undefined : next].map((frame) =>
        frame ? (
          <View key={frame.key} style={[styles.picture, place(frame), frame === shown ? null : styles.unseen]}>
            <Image
              source={{ uri: frame.uri }}
              fadeDuration={0}
              resizeMode="stretch"
              onLoad={() => settle(frame, true)}
              onError={() => settle(frame, false)}
              style={{ width: `${100 / frame.filled}%`, height: `${100 / frame.filled}%` }}
            />
          </View>
        ) : null,
      )}
      {touched ? (
        <Animated.View
          pointerEvents="none"
          style={[
            styles.mark,
            { left: touched.x - 18, top: touched.y - 18, backgroundColor: palette.accent, opacity: mark },
          ]}
        />
      ) : null}
      {shown ? null : <EmptyState busy title="Getting the page" />}
      {/* Touches land on this, so their place is measured from the room and not from a picture. */}
      <View style={StyleSheet.absoluteFill} />
    </View>
  );
}

const clamp = (value: number) => Math.max(-10_000, Math.min(10_000, value));

const styles = StyleSheet.create({
  room: { flex: 1, overflow: "hidden", justifyContent: "center" },
  picture: { position: "absolute", overflow: "hidden" },
  // It loads at its real size, not display: none, or Android would keep a tiny copy.
  unseen: { opacity: 0 },
  mark: { position: "absolute", width: 36, height: 36, borderRadius: 18 },
});
