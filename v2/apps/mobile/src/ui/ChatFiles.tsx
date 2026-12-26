import type { ThreadAttachment } from "@zli-v2/contracts";
import { createContext, type ReactNode, useCallback, useContext, useEffect, useId, useState } from "react";
import { ActivityIndicator, Image, Modal, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { SvgUri, SvgXml } from "react-native-svg";

import { useLink } from "../LinkContext.js";
import { loadChatFile, loadWorktreeImage, textFromBase64 } from "../lib/chatFiles.js";
import { drawingSize } from "../lib/zoom.js";
import { mono, radius, space, TAP, type, usePalette } from "../theme.js";
import { IconButton, Tappable } from "./components.js";
import { Icon } from "./Icon.js";
import { PictureViewer, type ViewerPicture } from "./PictureViewer.js";

type Shown =
  | { kind: "picture"; uri: string; width: number; height: number }
  | { kind: "drawing"; svg: string }
  | { kind: "svgUri"; uri: string }
  | { kind: "text"; text: string };
type State = { kind: "loading" } | { kind: "failed"; error: string } | { kind: "ready"; shown: Shown };

const THUMB = 132;
/** The tallest a picture stands in a reply. */
const MAX_HEIGHT = 360;

type Listed = { name: string; shown: Shown | undefined };
const GroupContext = createContext<Map<string, Listed> | undefined>(undefined);

/** Pictures inside open as one set, so a swipe in the viewer goes from one to the next. */
export function PictureGroup({ children }: { children: ReactNode }) {
  const [group] = useState(() => new Map<string, Listed>());
  return <GroupContext.Provider value={group}>{children}</GroupContext.Provider>;
}

function viewerPicture(key: string, name: string, shown: Shown): ViewerPicture | undefined {
  switch (shown.kind) {
    case "picture":
      return { key, name, uri: shown.uri, size: shown };
    case "drawing":
      return { key, name, drawing: <Drawing svg={shown.svg} />, size: drawingSize(shown.svg) };
    case "svgUri":
      return { key, name, drawing: <RemoteDrawing uri={shown.uri} />, size: { width: 4, height: 3 } };
    case "text":
      return undefined;
  }
}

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
  onDecodeError: () => void;
  name: string;
  large: boolean;
  silentOnError?: boolean;
  palette: ReturnType<typeof usePalette>;
}) {
  const id = useId();
  const group = useContext(GroupContext);
  const [open, setOpen] = useState<{ pictures: ViewerPicture[]; start: number }>();
  const [room, setRoom] = useState(0);
  const [natural, setNatural] = useState<{ width: number; height: number }>();
  const loaded = state.kind === "ready" ? state.shown : undefined;
  const shown = loaded?.kind === "picture" && natural ? { ...loaded, ...natural } : loaded;
  // Its place is taken on mount, so a picture that loads late still comes where the message shows it.
  useEffect(() => {
    group?.set(id, { name: "", shown: undefined });
    return () => void group?.delete(id);
  }, [group, id]);
  useEffect(() => {
    group?.set(id, { name, shown });
  });
  const openViewer = () => {
    if (!shown) return;
    const listed = group ? [...group] : [[id, { name, shown }] as const];
    const pictures = listed.flatMap(([key, entry]) => {
      const each = entry.shown && viewerPicture(key, entry.name, entry.shown);
      return each ? [each] : [];
    });
    setOpen({
      pictures,
      start: Math.max(
        0,
        pictures.findIndex((each) => each.key === id),
      ),
    });
  };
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
  const real =
    shown?.kind === "drawing" ? drawingSize(shown.svg) : shown?.kind === "picture" ? shown : { width: 4, height: 3 };
  const ratio = real.height > 0 ? real.width / real.height : 4 / 3;
  // The whole picture shows unless it is very tall or wide; then it is cropped, and the full one is a tap away.
  const height = Math.max(64, Math.min(MAX_HEIGHT, room / ratio));
  const size = large
    ? {
        width: room > 0 ? Math.min(room, Math.max(140, height * ratio)) : ("100%" as const),
        height: room > 0 ? height : THUMB,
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
        onPress={openViewer}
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
            onLoad={({ nativeEvent }) => {
              const { width, height: tall } = nativeEvent.source ?? {};
              if (width > 0 && tall > 0) setNatural((known) => known ?? { width, height: tall });
            }}
          />
        ) : shown?.kind === "drawing" ? (
          <Drawing svg={shown.svg} />
        ) : shown?.kind === "svgUri" ? (
          <RemoteDrawing uri={shown.uri} />
        ) : (
          <ActivityIndicator size="small" color={palette.muted} />
        )}
      </Tappable>
      {open ? <PictureViewer {...open} onClose={() => setOpen(undefined)} /> : null}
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
        <TextReader
          name={file.name}
          text={
            state.kind === "failed"
              ? state.error
              : state.kind === "ready" && state.shown.kind === "text"
                ? state.shown.text
                : "Loading"
          }
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}

/** Pasted text over the whole screen. */
function TextReader({ name, text, onClose }: { name: string; text: string; onClose: () => void }) {
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  return (
    <Modal visible animationType="fade" statusBarTranslucent navigationBarTranslucent onRequestClose={onClose}>
      <View style={[local.reader, { backgroundColor: palette.canvas }]}>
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
        <ScrollView contentContainerStyle={{ padding: space.lg, paddingBottom: insets.bottom + space.xl }}>
          <Text selectable style={[local.text, { color: palette.text }]}>
            {text}
          </Text>
        </ScrollView>
      </View>
    </Modal>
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
  large: { width: "100%", minWidth: 200 },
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
  reader: { flex: 1 },
  bar: {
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
