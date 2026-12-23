import type { ThreadAttachment } from "@zli-v2/contracts";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Animated,
  type GestureResponderEvent,
  Image,
  Modal,
  PanResponder,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { SvgUri, SvgXml } from "react-native-svg";

import { useLink } from "../LinkContext.js";
import { loadChatFile, loadWorktreeImage, textFromBase64 } from "../lib/chatFiles.js";
import { mono, radius, space, TAP, type, usePalette } from "../theme.js";
import { IconButton, Tappable } from "./components.js";
import { Icon } from "./Icon.js";

type Shown =
  | { kind: "picture"; uri: string; width: number; height: number }
  | { kind: "drawing"; svg: string }
  | { kind: "svgUri"; uri: string }
  | { kind: "text"; text: string };
type State = { kind: "loading" } | { kind: "failed"; error: string } | { kind: "ready"; shown: Shown };

const THUMB = 132;
/** Taps closer together than this zoom the picture in or out. */
const DOUBLE_TAP_MS = 280;
const MAX_ZOOM = 5;

function pictureSize(uri: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    Image.getSize(uri, (width, height) => resolve({ width, height }), reject);
  });
}

/** Reads an attachment or worktree image once it shows. `retry` reads it again after a failure. */
function useLoadedFile(
  source:
    | { kind: "attachment"; threadId: string; path: string }
    | { kind: "worktree"; worktreeId: string; path: string },
  wanted: boolean,
): [State, () => void] {
  const link = useLink();
  const [state, setState] = useState<State>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const kind = source.kind;
  const scopeId = source.kind === "attachment" ? source.threadId : source.worktreeId;
  const { path } = source;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new attempt reads the file again.
  useEffect(() => {
    if (!wanted) return undefined;
    let live = true;
    const show = (next: State) => {
      if (live) setState(next);
    };
    void (async () => {
      const loaded =
        kind === "attachment" ? await loadChatFile(link, scopeId, path) : await loadWorktreeImage(link, scopeId, path);
      if (!loaded.ok) return show({ kind: "failed", error: loaded.error });
      const { mimeType, dataBase64 } = loaded.file;
      if (mimeType === "text/plain")
        return show({ kind: "ready", shown: { kind: "text", text: textFromBase64(dataBase64) } });
      if (mimeType === "image/svg+xml") {
        return show({ kind: "ready", shown: { kind: "drawing", svg: textFromBase64(dataBase64) } });
      }
      if (!mimeType.startsWith("image/")) {
        return show({ kind: "failed", error: "This phone previews images only." });
      }
      const uri = `data:${mimeType};base64,${dataBase64}`;
      try {
        show({ kind: "ready", shown: { kind: "picture", uri, ...(await pictureSize(uri)) } });
      } catch {
        // Android Fresco can reject Image.getSize on data URIs even when <Image> renders them; fall back to 4:3.
        show({ kind: "ready", shown: { kind: "picture", uri, width: 4, height: 3 } });
      }
    })();
    return () => {
      live = false;
    };
  }, [link, kind, scopeId, path, wanted, attempt]);
  const retry = useCallback(() => {
    setState({ kind: "loading" });
    setAttempt((value) => value + 1);
  }, []);
  return [state, retry];
}

/**
 * The files a chat message carries. Pictures show small in the bubble and open full screen; pasted text is a chip that
 * opens the same way. `large` is for a picture an agent put in the chat to be looked at.
 */
export function ChatFiles({
  threadId,
  files,
  large = false,
}: {
  threadId: string;
  files: readonly ThreadAttachment[];
  large?: boolean;
}) {
  if (files.length === 0) return null;
  return (
    <View style={local.files}>
      {files.map((file) =>
        file.mimeType === "text/plain" ? (
          <TextChip key={file.path} threadId={threadId} file={file} />
        ) : (
          <Picture
            key={file.path}
            source={{ kind: "attachment", threadId, path: file.path }}
            name={file.name}
            large={large}
          />
        ),
      )}
    </View>
  );
}

/** An image read from the chat's worktree or temp folder via `files.readData` / `files.readImage`. */
export function WorktreeImage({
  worktreeId,
  path,
  name,
  large = true,
  silentOnError = false,
}: {
  worktreeId: string;
  path: string;
  name: string;
  large?: boolean;
  /** When true (mentioned inline-code images), hide silently if the file does not exist. */
  silentOnError?: boolean;
}) {
  return (
    <Picture source={{ kind: "worktree", worktreeId, path }} name={name} large={large} silentOnError={silentOnError} />
  );
}

const DATA_SVG_BASE64 = /^data:image\/svg\+xml;base64,([a-z0-9+/=]+)$/iu;
const REMOTE_SVG = /^https?:\/\/[^?#]+\.svg(?:[?#]|$)/iu;

/** A remote http(s) or inline `data:image/...` image with real aspect ratio and fullscreen pinch-to-zoom. */
export function UrlImage({ uri, name, large = true }: { uri: string; name: string; large?: boolean }) {
  const palette = usePalette();
  const [state, setState] = useState<State>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new attempt reloads the URL.
  useEffect(() => {
    let live = true;
    const svgMatch = DATA_SVG_BASE64.exec(uri);
    if (svgMatch?.[1]) {
      try {
        setState({ kind: "ready", shown: { kind: "drawing", svg: textFromBase64(svgMatch[1]) } });
      } catch {
        setState({ kind: "failed", error: "The SVG image could not be read." });
      }
      return undefined;
    }
    if (REMOTE_SVG.test(uri)) {
      setState({ kind: "ready", shown: { kind: "svgUri", uri } });
      return undefined;
    }
    setState({ kind: "loading" });
    void pictureSize(uri)
      .then((dims) => {
        if (live) setState({ kind: "ready", shown: { kind: "picture", uri, ...dims } });
      })
      .catch(() => {
        if (live) setState({ kind: "ready", shown: { kind: "picture", uri, width: 4, height: 3 } });
      });
    return () => {
      live = false;
    };
  }, [uri, attempt]);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  return (
    <PictureView
      state={state}
      retry={retry}
      onDecodeError={() => setState({ kind: "failed", error: "The image could not be loaded." })}
      name={name}
      large={large}
      palette={palette}
    />
  );
}

function Picture({
  source,
  name,
  large,
  silentOnError = false,
}: {
  source:
    | { kind: "attachment"; threadId: string; path: string }
    | { kind: "worktree"; worktreeId: string; path: string };
  name: string;
  large: boolean;
  silentOnError?: boolean;
}) {
  const palette = usePalette();
  const [state, retry] = useLoadedFile(source, true);
  const [decodeFailed, setDecodeFailed] = useState(false);
  const effective: State = decodeFailed ? { kind: "failed", error: "This phone cannot open the picture." } : state;
  const handleRetry = useCallback(() => {
    setDecodeFailed(false);
    retry();
  }, [retry]);
  return (
    <PictureView
      state={effective}
      retry={handleRetry}
      onDecodeError={() => setDecodeFailed(true)}
      name={name}
      large={large}
      silentOnError={silentOnError}
      palette={palette}
    />
  );
}

function PictureView({
  state,
  retry,
  onDecodeError,
  name,
  large,
  silentOnError = false,
  palette,
}: {
  state: State;
  retry: () => void;
  onDecodeError?: () => void;
  name: string;
  large: boolean;
  silentOnError?: boolean;
  palette: ReturnType<typeof usePalette>;
}) {
  const [open, setOpen] = useState(false);
  const [room, setRoom] = useState(0);
  if (state.kind === "failed") {
    if (silentOnError) return null;
    return (
      <Tappable
        accessibilityRole="button"
        accessibilityLabel={`${name} could not be shown. ${state.error} Try again`}
        onPress={retry}
        focusRadius={radius.md}
        style={({ pressed }) => [local.failed, { backgroundColor: pressed ? palette.overlay : palette.well }]}
      >
        <Icon name="reload" size={16} color={palette.muted} />
        <View style={local.failedText}>
          <Text style={[local.name, { color: palette.text }]} numberOfLines={1}>
            {name}
          </Text>
          <Text style={[local.reason, { color: palette.muted }]}>{`${state.error} Tap to try again.`}</Text>
        </View>
      </Tappable>
    );
  }
  const shown = state.kind === "ready" ? state.shown : undefined;
  const ratio = shown?.kind === "picture" && shown.height > 0 ? shown.width / shown.height : 4 / 3;
  // A very tall or wide picture is cropped to a shape that still reads as a picture; the full one is a tap away.
  const size = large
    ? {
        width: "100%" as const,
        minWidth: room > 0 ? undefined : 200,
        height: room > 0 ? Math.min(360, room / Math.max(0.6, ratio)) : THUMB,
      }
    : { width: Math.round(THUMB * Math.min(1.5, Math.max(0.7, ratio))), height: THUMB };
  return (
    <View
      style={large ? local.large : null}
      onLayout={large ? (event) => setRoom(event.nativeEvent.layout.width) : undefined}
    >
      <Tappable
        accessibilityRole="imagebutton"
        accessibilityLabel={shown ? `Open ${name}` : `Loading ${name}`}
        disabled={!shown}
        onPress={() => setOpen(true)}
        focusRadius={radius.md}
        style={({ pressed }) => [
          local.picture,
          size,
          { backgroundColor: palette.well, borderColor: palette.border, opacity: pressed ? 0.8 : 1 },
        ]}
      >
        {shown?.kind === "picture" ? (
          <Image
            source={{ uri: shown.uri }}
            style={StyleSheet.absoluteFill}
            resizeMode="cover"
            onError={onDecodeError}
          />
        ) : shown?.kind === "drawing" ? (
          <Drawing svg={shown.svg} />
        ) : shown?.kind === "svgUri" ? (
          <RemoteDrawing uri={shown.uri} />
        ) : (
          <ActivityIndicator size="small" color={palette.muted} />
        )}
      </Tappable>
      {open && shown ? <Viewer name={name} shown={shown} onClose={() => setOpen(false)} /> : null}
    </View>
  );
}

function Drawing({ svg }: { svg: string }) {
  const palette = usePalette();
  const [broken, setBroken] = useState(false);
  if (broken) return <Icon name="image" size={22} color={palette.muted} />;
  return <SvgXml xml={svg} width="100%" height="100%" onError={() => setBroken(true)} />;
}

function RemoteDrawing({ uri }: { uri: string }) {
  const palette = usePalette();
  const [broken, setBroken] = useState(false);
  if (broken) return <Icon name="image" size={22} color={palette.muted} />;
  return <SvgUri uri={uri} width="100%" height="100%" onError={() => setBroken(true)} />;
}

function TextChip({ threadId, file }: { threadId: string; file: ThreadAttachment }) {
  const palette = usePalette();
  const [open, setOpen] = useState(false);
  const [state, retry] = useLoadedFile({ kind: "attachment", threadId, path: file.path }, open);
  return (
    <>
      <Tappable
        accessibilityRole="button"
        accessibilityLabel={`Read ${file.name}`}
        onPress={() => {
          if (state.kind === "failed") retry();
          setOpen(true);
        }}
        focusRadius={radius.sm}
        style={({ pressed }) => [local.chip, { backgroundColor: pressed ? palette.raised : palette.overlay }]}
      >
        <Icon name="file" size={15} color={palette.muted} />
        <Text style={[local.name, { color: palette.text }]} numberOfLines={1}>
          {file.name}
        </Text>
      </Tappable>
      {open ? (
        <Viewer
          name={file.name}
          shown={
            state.kind === "ready"
              ? state.shown
              : { kind: "text", text: state.kind === "failed" ? state.error : "Loading" }
          }
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}

/** One file over the whole screen. Pictures take a pinch, a drag, and a double tap. */
function Viewer({ name, shown, onClose }: { name: string; shown: Shown; onClose: () => void }) {
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const text = shown.kind === "text";
  return (
    <Modal visible animationType="fade" statusBarTranslucent navigationBarTranslucent onRequestClose={onClose}>
      <View style={[local.viewer, { backgroundColor: text ? palette.canvas : "#000" }]}>
        {text ? (
          <ScrollView
            contentContainerStyle={{
              paddingTop: insets.top + TAP + space.lg,
              paddingBottom: insets.bottom + space.xl,
              paddingHorizontal: space.lg,
            }}
          >
            <Text selectable style={[local.text, { color: palette.text }]}>
              {shown.text}
            </Text>
          </ScrollView>
        ) : (
          <Zoomable>
            {shown.kind === "picture" ? (
              <Image
                source={{ uri: shown.uri }}
                accessibilityLabel={name}
                style={StyleSheet.absoluteFill}
                resizeMode="contain"
              />
            ) : shown.kind === "svgUri" ? (
              <View style={[StyleSheet.absoluteFill, local.sheet]}>
                <RemoteDrawing uri={shown.uri} />
              </View>
            ) : (
              <View style={[StyleSheet.absoluteFill, local.sheet]}>
                <Drawing svg={shown.svg} />
              </View>
            )}
          </Zoomable>
        )}
        {/* The bar is solid so its words stay readable over any picture. */}
        <View
          style={[
            local.bar,
            { paddingTop: insets.top + space.xs, backgroundColor: palette.surface, borderColor: palette.border },
          ]}
        >
          <Text style={[local.title, { color: palette.text }]} numberOfLines={1}>
            {name}
          </Text>
          <IconButton icon="x" label="Close" variant="plain" onPress={onClose} />
        </View>
      </View>
    </Modal>
  );
}

function spread(event: GestureResponderEvent): number | undefined {
  const [first, second] = event.nativeEvent.touches;
  return first && second ? Math.hypot(first.pageX - second.pageX, first.pageY - second.pageY) : undefined;
}

function Zoomable({ children }: { children: ReactNode }) {
  const window = useWindowDimensions();
  const scale = useRef(new Animated.Value(1)).current;
  const pan = useRef(new Animated.ValueXY({ x: 0, y: 0 })).current;
  const at = useRef({ scale: 1, x: 0, y: 0 });
  const start = useRef({ scale: 1, x: 0, y: 0, spread: undefined as number | undefined });
  const lastTap = useRef(0);
  const size = useRef(window);
  size.current = window;

  const place = useCallback(
    (next: { scale: number; x: number; y: number }, animated = false) => {
      const zoom = Math.min(MAX_ZOOM, Math.max(1, next.scale));
      // The picture's edge never goes further in than the middle of the screen it came from.
      const reachX = (size.current.width * (zoom - 1)) / 2;
      const reachY = (size.current.height * (zoom - 1)) / 2;
      const x = Math.min(reachX, Math.max(-reachX, next.x));
      const y = Math.min(reachY, Math.max(-reachY, next.y));
      at.current = { scale: zoom, x, y };
      if (animated) {
        Animated.parallel([
          Animated.timing(scale, { toValue: zoom, duration: 180, useNativeDriver: true }),
          Animated.timing(pan, { toValue: { x, y }, duration: 180, useNativeDriver: true }),
        ]).start();
      } else {
        scale.setValue(zoom);
        pan.setValue({ x, y });
      }
    },
    [pan, scale],
  );

  const responder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderGrant: (event) => {
        start.current = { ...at.current, spread: spread(event) };
      },
      onPanResponderMove: (event, gesture) => {
        const wide = spread(event);
        const from = start.current;
        // A finger that joins or leaves starts the gesture again from where the picture is now.
        if ((wide === undefined) !== (from.spread === undefined)) {
          start.current = { ...at.current, x: at.current.x - gesture.dx, y: at.current.y - gesture.dy, spread: wide };
          return;
        }
        place({
          scale: wide !== undefined && from.spread ? (from.scale * wide) / from.spread : from.scale,
          x: from.x + gesture.dx,
          y: from.y + gesture.dy,
        });
      },
      onPanResponderRelease: (_event, gesture) => {
        if (Math.abs(gesture.dx) > 8 || Math.abs(gesture.dy) > 8) return;
        const now = Date.now();
        if (now - lastTap.current < DOUBLE_TAP_MS) {
          lastTap.current = 0;
          place({ scale: at.current.scale > 1 ? 1 : 2.5, x: 0, y: 0 }, true);
        } else {
          lastTap.current = now;
        }
      },
    }),
  ).current;

  return (
    <View style={local.viewer} {...responder.panHandlers}>
      <Animated.View style={[local.viewer, { transform: [...pan.getTranslateTransform(), { scale }] }]}>
        {children}
      </Animated.View>
    </View>
  );
}

const local = StyleSheet.create({
  files: { flexDirection: "row", flexWrap: "wrap", gap: space.sm },
  picture: {
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
  },
  large: { width: "100%" },
  failed: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    maxWidth: "100%",
    minHeight: TAP,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
    borderRadius: radius.md,
  },
  failedText: { flexShrink: 1 },
  reason: { ...type.caption },
  chip: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs + 2,
    maxWidth: "100%",
    minHeight: TAP,
    paddingHorizontal: space.md,
    borderRadius: radius.sm,
  },
  name: { ...type.meta, flexShrink: 1 },
  viewer: { flex: 1 },
  sheet: { backgroundColor: "#fff" },
  bar: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    paddingLeft: space.lg,
    paddingRight: space.xs,
    paddingBottom: space.xs,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  title: { ...type.footnote, flex: 1, fontWeight: "600" },
  text: { ...type.meta, fontFamily: mono },
});
