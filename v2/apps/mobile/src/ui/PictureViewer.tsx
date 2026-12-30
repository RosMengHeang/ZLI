import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Animated,
  type GestureResponderEvent,
  Image,
  Modal,
  PanResponder,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import {
  DOUBLE_TAP_ZOOM,
  fit,
  MAX_ZOOM,
  type Point,
  RESTING,
  type Size,
  settle,
  type View as Zoom,
  zoomAt,
} from "../lib/zoom.js";
import { radius, space, TAP, type } from "../theme.js";
import { Tappable, useReducedMotion } from "./components.js";
import { Icon } from "./Icon.js";

export type ViewerPicture = {
  key: string;
  name: string;
  size: Size;
  /** A picture's address, or a drawing to put on white paper. */
  uri?: string;
  drawing?: ReactNode;
};

const DOUBLE_TAP_MS = 260;
/** Movement under this is still a tap. */
const TAP_SLOP = 8;
const GAP = 20;
/** Past these, letting go turns the page or closes the viewer. */
const TURN_DISTANCE = 70;
const CLOSE_DISTANCE = 110;
const FLICK = 0.45;

type Mode = "none" | "pinch" | "pan" | "turn" | "close";

function middle(event: GestureResponderEvent, screen: Size): { point: Point; spread: number | undefined } {
  const [first, second] = event.nativeEvent.touches;
  const a = first ?? event.nativeEvent;
  const b = second ?? a;
  return {
    point: { x: (a.pageX + b.pageX) / 2 - screen.width / 2, y: (a.pageY + b.pageY) / 2 - screen.height / 2 },
    spread: first && second ? Math.hypot(first.pageX - second.pageX, first.pageY - second.pageY) : undefined,
  };
}

/**
 * A message's pictures over the whole screen. Pinch and double tap zoom at the fingers, a drag moves an enlarged
 * picture, a swipe sideways shows the next one, a swipe up or down closes, and a tap hides the bar.
 */
export function PictureViewer({
  pictures,
  start,
  onClose,
}: {
  pictures: readonly ViewerPicture[];
  start: number;
  onClose: () => void;
}) {
  const insets = useSafeAreaInsets();
  const window = useWindowDimensions();
  const reduced = useReducedMotion();
  const [measured, setMeasured] = useState<Size>();
  const screen = measured ?? { width: window.width, height: window.height };
  const [index, setIndex] = useState(start);
  const [chrome, setChrome] = useState(true);
  /** Real sizes for pictures whose size was not known before they were drawn. */
  const [sizes, setSizes] = useState<Record<string, Size>>({});

  const scale = useRef(new Animated.Value(1)).current;
  const pan = useRef(new Animated.ValueXY({ x: 0, y: 0 })).current;
  const track = useRef(new Animated.Value(-start * (screen.width + GAP))).current;
  const drop = useRef(new Animated.Value(0)).current;
  /** Where the picture is or is springing to. A natively driven value read back here can be an old one. */
  const at = useRef<Zoom>(RESTING);
  const gesture = useRef({
    mode: "none" as Mode,
    from: RESTING as Zoom,
    point: { x: 0, y: 0 },
    spread: 0,
    moved: false,
  });
  const lastTap = useRef<{ time: number; point: Point }>({ time: 0, point: { x: 0, y: 0 } });
  const tapTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const picture = pictures[index];
  const fitted = fit((picture && sizes[picture.key]) ?? picture?.size ?? screen, screen);
  // The responder is made once, so it reads what it needs from here.
  const now = useRef({ screen, index, fitted, count: pictures.length, reduced, onClose });
  now.current = { screen, index, fitted, count: pictures.length, reduced, onClose };

  const place = useCallback(
    (next: Zoom, animated = false) => {
      at.current = next;
      if (!animated || now.current.reduced) {
        scale.setValue(next.scale);
        pan.setValue({ x: next.x, y: next.y });
        return;
      }
      const spring = { useNativeDriver: true, bounciness: 0, speed: 16 };
      Animated.parallel([
        Animated.spring(scale, { toValue: next.scale, ...spring }),
        Animated.spring(pan, { toValue: { x: next.x, y: next.y }, ...spring }),
      ]).start();
    },
    [pan, scale],
  );

  const turnTo = useCallback(
    (next: number) => {
      const { count, screen: room, reduced: still } = now.current;
      const target = Math.min(count - 1, Math.max(0, next));
      const toValue = -target * (room.width + GAP);
      if (target !== now.current.index) {
        place(RESTING);
        setIndex(target);
      }
      if (still) track.setValue(toValue);
      else Animated.spring(track, { toValue, useNativeDriver: true, bounciness: 0, speed: 18 }).start();
    },
    [place, track],
  );

  const close = useCallback(
    (direction: number) => {
      const { reduced: still, screen: room, onClose: done } = now.current;
      if (still || direction === 0) return done();
      Animated.timing(drop, { toValue: direction * room.height, duration: 180, useNativeDriver: true }).start(done);
    },
    [drop],
  );

  // A turned phone changes the page width, so the current page is put back in the middle.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new width moves the page here.
  useEffect(() => {
    track.setValue(-index * (screen.width + GAP));
    place(RESTING);
  }, [screen.width, screen.height]);
  useEffect(() => () => clearTimeout(tapTimer.current), []);

  const responder = useMemo(() => {
    const begin = (event: GestureResponderEvent, mode: Mode) => {
      const { point, spread } = middle(event, now.current.screen);
      gesture.current = { ...gesture.current, mode, from: at.current, point, spread: spread ?? 0 };
    };
    const tapped = (point: Point) => {
      const before = lastTap.current;
      const time = Date.now();
      if (time - before.time < DOUBLE_TAP_MS && Math.hypot(point.x - before.point.x, point.y - before.point.y) < 40) {
        clearTimeout(tapTimer.current);
        lastTap.current = { time: 0, point };
        const { fitted: size, screen: room } = now.current;
        place(at.current.scale > 1.01 ? RESTING : settle(zoomAt(at.current, DOUBLE_TAP_ZOOM, point), size, room), true);
        return;
      }
      lastTap.current = { time, point };
      tapTimer.current = setTimeout(() => setChrome((shown) => !shown), DOUBLE_TAP_MS);
    };
    return PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: (event) => {
        gesture.current.moved = false;
        begin(event, "none");
      },
      onPanResponderMove: (event) => {
        const { point, spread } = middle(event, now.current.screen);
        const current = gesture.current;
        if (spread !== undefined && current.mode !== "pinch") {
          if (current.mode === "turn") turnTo(now.current.index);
          if (current.mode === "close") drop.setValue(0);
          current.moved = true;
          return begin(event, "pinch");
        }
        // A finger that lifts from a pinch leaves the other one dragging from where the picture is now.
        if (spread === undefined && current.mode === "pinch") return begin(event, "pan");
        const dx = point.x - current.point.x;
        const dy = point.y - current.point.y;
        if (current.mode === "none") {
          if (Math.hypot(dx, dy) < TAP_SLOP) return;
          current.moved = true;
          if (at.current.scale > 1.01) return begin(event, "pan");
          return begin(event, Math.abs(dx) > Math.abs(dy) && now.current.count > 1 ? "turn" : "close");
        }
        const { screen: room, index: page, count } = now.current;
        if (current.mode === "pinch" && spread !== undefined && current.spread > 0) {
          const wanted = (current.from.scale * spread) / current.spread;
          // Past a limit the picture follows the fingers less and less, and settles when they lift.
          const eased =
            wanted > MAX_ZOOM ? MAX_ZOOM + (wanted - MAX_ZOOM) * 0.25 : wanted < 1 ? 1 - (1 - wanted) * 0.4 : wanted;
          place(zoomAt(current.from, eased, current.point, point));
        } else if (current.mode === "pan") {
          place({ scale: current.from.scale, x: current.from.x + dx, y: current.from.y + dy });
        } else if (current.mode === "turn") {
          const atEnd = (page === 0 && dx > 0) || (page === count - 1 && dx < 0);
          track.setValue(-page * (room.width + GAP) + (atEnd ? dx * 0.3 : dx));
        } else if (current.mode === "close") {
          drop.setValue(dy);
        }
      },
      onPanResponderRelease: (event, { vx, vy }) => {
        const { point } = middle(event, now.current.screen);
        const { mode, moved, point: from } = gesture.current;
        gesture.current.mode = "none";
        const { fitted: size, screen: room, index: page } = now.current;
        if (!moved) return tapped(point);
        if (mode === "turn") {
          const dx = point.x - from.x;
          const turn = Math.abs(dx) > TURN_DISTANCE || Math.abs(vx) > FLICK ? -Math.sign(dx) : 0;
          turnTo(page + turn);
        } else if (mode === "close") {
          const dy = point.y - from.y;
          if (Math.abs(dy) > CLOSE_DISTANCE || Math.abs(vy) > FLICK * 1.6) return close(Math.sign(dy) || 1);
          Animated.spring(drop, { toValue: 0, useNativeDriver: true, bounciness: 0, speed: 18 }).start();
        } else {
          // A flick carries an enlarged picture a little further.
          const thrown =
            mode === "pan" ? { ...at.current, x: at.current.x + vx * 140, y: at.current.y + vy * 140 } : at.current;
          place(settle(thrown, size, room), true);
        }
      },
      onPanResponderTerminate: () => {
        gesture.current.mode = "none";
        turnTo(now.current.index);
        drop.setValue(0);
        place(settle(at.current, now.current.fitted, now.current.screen), true);
      },
    });
  }, [close, drop, place, track, turnTo]);

  const fade = drop.interpolate({
    inputRange: [-screen.height * 0.6, 0, screen.height * 0.6],
    outputRange: [0, 1, 0],
    extrapolate: "clamp",
  });
  const many = pictures.length > 1;
  if (!picture) return null;
  return (
    <Modal
      visible
      transparent
      animationType={reduced ? "none" : "fade"}
      statusBarTranslucent
      navigationBarTranslucent
      supportedOrientations={["portrait", "landscape"]}
      onRequestClose={onClose}
    >
      <View style={local.fill} onLayout={(event) => setMeasured(event.nativeEvent.layout)}>
        <Animated.View style={[StyleSheet.absoluteFill, local.backdrop, { opacity: fade }]} />
        <Animated.View
          style={[local.fill, { transform: [{ translateY: drop }] }]}
          accessible
          accessibilityRole="image"
          accessibilityLabel={many ? `${picture.name}, ${index + 1} of ${pictures.length}` : picture.name}
          accessibilityActions={
            many
              ? [
                  { name: "increment", label: "Next picture" },
                  { name: "decrement", label: "Previous picture" },
                ]
              : []
          }
          onAccessibilityAction={({ nativeEvent }) => turnTo(index + (nativeEvent.actionName === "increment" ? 1 : -1))}
          {...responder.panHandlers}
        >
          <Animated.View style={[local.fill, { transform: [{ translateX: track }] }]} pointerEvents="none">
            {pictures.map((entry, page) => {
              if (Math.abs(page - index) > 1) return null;
              const size = fit(sizes[entry.key] ?? entry.size, screen);
              return (
                <Animated.View
                  key={entry.key}
                  style={[
                    local.page,
                    { left: page * (screen.width + GAP), width: screen.width, height: screen.height },
                    page === index ? { transform: [...pan.getTranslateTransform(), { scale }] } : null,
                  ]}
                >
                  {entry.uri ? (
                    <Image
                      source={{ uri: entry.uri }}
                      style={size}
                      resizeMode="contain"
                      onLoad={({ nativeEvent }) => {
                        const { width, height } = nativeEvent.source ?? {};
                        if (width > 0 && height > 0) {
                          setSizes((known) =>
                            known[entry.key] ? known : { ...known, [entry.key]: { width, height } },
                          );
                        }
                      }}
                    />
                  ) : (
                    <View style={[size, local.paper]}>{entry.drawing}</View>
                  )}
                </Animated.View>
              );
            })}
          </Animated.View>
        </Animated.View>
        {chrome ? (
          <Animated.View style={[local.bar, { paddingTop: insets.top + space.xs, opacity: fade }]}>
            <View style={local.words}>
              <Text style={local.title} numberOfLines={1}>
                {picture.name}
              </Text>
              {many ? <Text style={local.count}>{`${index + 1} of ${pictures.length}`}</Text> : null}
            </View>
            <Tappable
              accessibilityRole="button"
              accessibilityLabel="Close"
              onPress={onClose}
              focusRadius={radius.round}
              style={({ pressed }) => [local.close, pressed ? local.closePressed : null]}
            >
              <Icon name="x" size={20} color="#fff" />
            </Tappable>
          </Animated.View>
        ) : null}
      </View>
    </Modal>
  );
}

// A picture is looked at on black in every theme, so these colors do not come from the palette.
const local = StyleSheet.create({
  fill: { flex: 1 },
  backdrop: { backgroundColor: "#000" },
  page: { position: "absolute", top: 0, alignItems: "center", justifyContent: "center" },
  paper: { backgroundColor: "#fff" },
  bar: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    paddingLeft: space.lg,
    paddingRight: space.sm,
    paddingBottom: space.xs,
    backgroundColor: "rgba(0, 0, 0, 0.6)",
  },
  words: { flex: 1, minWidth: 0 },
  title: { ...type.footnote, fontWeight: "600", color: "#fff" },
  count: { ...type.caption, color: "rgba(255, 255, 255, 0.72)", fontVariant: ["tabular-nums"] },
  close: { width: TAP, height: TAP, alignItems: "center", justifyContent: "center", borderRadius: TAP / 2 },
  closePressed: { backgroundColor: "rgba(255, 255, 255, 0.16)" },
});
