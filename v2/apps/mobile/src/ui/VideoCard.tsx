import { useVideoPlayer, VideoView } from "expo-video";
import { type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ActivityIndicator, Image, StyleSheet, Text, View } from "react-native";

import { useLink } from "../LinkContext.js";
import { AUTO_LOAD_BYTES, sizeLabel } from "../lib/videos.js";
import { radius, space, TAP, type, usePalette } from "../theme.js";
import { type VideoCover, videoCover } from "../videoCover.js";
import { videos } from "../videoStore.js";
import { Tappable } from "./components.js";
import { Icon } from "./Icon.js";
import { openWebLink } from "./Links.js";

const MAX_HEIGHT = 360;
const WIDE = 16 / 9;

/** A box in the video's shape, as wide as the chat unless that would make it taller than `MAX_HEIGHT`. */
function Frame({ ratio, children }: { ratio: number; children: ReactNode }) {
  const palette = usePalette();
  const [room, setRoom] = useState(0);
  const height = Math.min(MAX_HEIGHT, room / ratio);
  return (
    <View style={local.room} onLayout={(event) => setRoom(event.nativeEvent.layout.width)}>
      {room > 0 ? (
        <View
          style={[
            local.frame,
            {
              width: Math.min(room, height * ratio),
              height,
              backgroundColor: palette.well,
              borderColor: palette.border,
            },
          ]}
        >
          {children}
        </View>
      ) : null}
    </View>
  );
}

function PlayButton() {
  return (
    <View style={local.play}>
      <Icon name="play" size={24} color="#fff" strokeWidth={2} />
    </View>
  );
}

function Caption({ name, detail }: { name: string; detail?: string | undefined }) {
  const palette = usePalette();
  return (
    <View style={local.caption}>
      <Icon name="play" size={12} color={palette.dim} />
      <Text style={[local.name, { color: palette.muted }]} numberOfLines={1}>
        {name}
      </Text>
      {detail ? <Text style={[local.detail, { color: palette.dim }]}>{detail}</Text> : null}
    </View>
  );
}

function Failed({
  name,
  message,
  action,
  onPress,
}: {
  name: string;
  message: string;
  action: string;
  onPress(): void;
}) {
  const palette = usePalette();
  return (
    <Tappable
      accessibilityRole="button"
      accessibilityLabel={`${name}. ${message} ${action}`}
      onPress={onPress}
      focusRadius={radius.md}
      style={({ pressed }) => [local.failed, { backgroundColor: pressed ? palette.overlay : palette.well }]}
    >
      <Icon name="reload" size={16} color={palette.muted} />
      <View style={local.failedText}>
        <Text style={[local.failedName, { color: palette.text }]} numberOfLines={1}>
          {name}
        </Text>
        <Text style={[local.detail, { color: palette.muted }]}>{`${message} ${action}`}</Text>
      </View>
    </Tappable>
  );
}

/** Plays as soon as it is on screen, with the system's own controls. */
function Player({
  uri,
  name,
  detail,
  cover,
  web = false,
}: {
  uri: string;
  name: string;
  detail?: string | undefined;
  /** Stays up until the player has drawn, so pressing play never flashes an empty box. */
  cover?: VideoCover | undefined;
  web?: boolean;
}) {
  const palette = usePalette();
  const [drawn, setDrawn] = useState(false);
  const [ratio, setRatio] = useState(cover?.ratio ?? WIDE);
  const [broken, setBroken] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const player = useVideoPlayer(uri, (created) => created.play());
  useEffect(() => {
    const measure = (size: { width: number; height: number } | undefined) => {
      if (size && size.width > 0 && size.height > 0) setRatio(size.width / size.height);
    };
    measure(player.videoTrack?.size);
    const listeners = [
      player.addListener("videoTrackChange", ({ videoTrack }) => measure(videoTrack?.size)),
      player.addListener("statusChange", ({ status }) => setBroken(status === "error")),
    ];
    return () => {
      for (const listener of listeners) listener.remove();
    };
  }, [player]);

  if (broken) {
    return (
      <Failed
        name={name}
        message="This phone cannot play the video."
        action={web ? "Tap to open it in the browser." : "Tap to try again."}
        onPress={() => {
          if (web) return openWebLink(uri);
          setBroken(false);
          setAttempt((value) => value + 1);
          void player
            .replaceAsync(uri)
            .then(() => player.play())
            .catch(() => setBroken(true));
        }}
      />
    );
  }
  return (
    <View style={local.card}>
      <Frame ratio={ratio}>
        <VideoView
          key={attempt}
          player={player}
          style={StyleSheet.absoluteFill}
          contentFit="contain"
          nativeControls
          buttonOptions={{ showNext: false, showPrevious: false }}
          // A surface view is a hole in the window: it would not scroll or round its corners with the chat.
          surfaceType="textureView"
          onFirstFrameRender={() => setDrawn(true)}
          accessibilityLabel={name}
        />
        {cover && !drawn ? (
          <Image source={{ uri: cover.uri }} style={StyleSheet.absoluteFill} resizeMode="cover" />
        ) : null}
        {drawn ? null : <ActivityIndicator color={cover ? "#fff" : palette.muted} style={cover ? local.play : null} />}
      </Frame>
      <Caption name={name} detail={detail} />
    </View>
  );
}

/** A video on the phone: its first frame until it is tapped. */
function StoredVideo({
  uri,
  name,
  detail,
  playAtOnce,
}: {
  uri: string;
  name: string;
  detail: string;
  playAtOnce: boolean;
}) {
  const [started, setStarted] = useState(playAtOnce);
  const [cover, setCover] = useState<VideoCover>();
  useEffect(() => {
    let current = true;
    void videoCover(uri).then((found) => {
      if (current) setCover(found);
    });
    return () => {
      current = false;
    };
  }, [uri]);
  if (started) return <Player uri={uri} name={name} detail={detail} cover={cover} />;
  return (
    <View style={local.card}>
      <Frame ratio={cover?.ratio ?? WIDE}>
        {cover ? <Image source={{ uri: cover.uri }} style={StyleSheet.absoluteFill} resizeMode="cover" /> : null}
        <Tappable
          accessibilityRole="button"
          accessibilityLabel={`Play ${name}`}
          onPress={() => setStarted(true)}
          focusRadius={radius.md}
          style={({ pressed }) => [StyleSheet.absoluteFill, local.cover, { opacity: pressed ? 0.75 : 1 }]}
        >
          <PlayButton />
        </Tappable>
      </Frame>
      <Caption name={name} detail={detail} />
    </View>
  );
}

/** A video on the web. It loads on a tap, so a chat never contacts a site by being opened. */
export function WebVideo({ uri, name }: { uri: string; name: string }) {
  const [wanted, setWanted] = useState(false);
  if (wanted) return <Player uri={uri} name={name} web />;
  return (
    <View style={local.card}>
      <Frame ratio={WIDE}>
        <Tappable
          accessibilityRole="button"
          accessibilityLabel={`Play ${name}`}
          onPress={() => setWanted(true)}
          focusRadius={radius.md}
          style={({ pressed }) => [StyleSheet.absoluteFill, local.cover, { opacity: pressed ? 0.75 : 1 }]}
        >
          <PlayButton />
        </Tappable>
      </Frame>
      <Caption name={name} />
    </View>
  );
}

/** A video file from the chat's folder. The phone loads small ones itself and asks before a large one. */
export function WorktreeVideo({
  worktreeId,
  path,
  name,
  silentOnError = false,
}: {
  worktreeId: string;
  path: string;
  name: string;
  /** For files a reply only mentions: nothing shows until the desktop says the file is there. */
  silentOnError?: boolean;
}) {
  const link = useLink();
  const palette = usePalette();
  const state = useSyncExternalStore(videos.subscribe, () => videos.state(worktreeId, path));
  const [asked, setAsked] = useState(false);
  const automatic = useRef(false);
  const seen = useRef(false);
  if (state.kind !== "new" && state.kind !== "failed") seen.current = true;

  useEffect(() => {
    automatic.current = false;
    void videos.check(link, worktreeId, path);
  }, [link, worktreeId, path]);
  useEffect(() => {
    if (state.kind !== "idle" || state.size > AUTO_LOAD_BYTES || automatic.current) return;
    automatic.current = true;
    void videos.load(link, worktreeId, path);
  }, [state, link, worktreeId, path]);

  if (silentOnError && !seen.current) return null;
  if (state.kind === "ready") {
    return (
      <StoredVideo key={state.uri} uri={state.uri} name={name} detail={sizeLabel(state.size)} playAtOnce={asked} />
    );
  }
  if (state.kind === "failed") {
    return (
      <Failed
        name={name}
        message={state.error}
        action="Tap to try again."
        onPress={() => void videos.load(link, worktreeId, path)}
      />
    );
  }
  const part = state.kind === "loading" && state.size > 0 ? state.loaded / state.size : 0;
  const detail =
    state.kind === "loading" && state.size > 0
      ? `${sizeLabel(state.loaded)} of ${sizeLabel(state.size)}`
      : state.kind === "idle"
        ? sizeLabel(state.size)
        : undefined;
  return (
    <View style={local.card}>
      <Frame ratio={WIDE}>
        <Tappable
          accessibilityRole="button"
          accessibilityLabel={
            state.kind === "loading" ? `Loading ${name}, ${Math.round(part * 100)}%. Stop` : `Load and play ${name}`
          }
          disabled={state.kind === "new"}
          onPress={() => {
            if (state.kind === "loading") {
              setAsked(false);
              videos.stop(worktreeId, path);
            } else {
              setAsked(true);
              void videos.load(link, worktreeId, path);
            }
          }}
          focusRadius={radius.md}
          style={({ pressed }) => [StyleSheet.absoluteFill, local.cover, { opacity: pressed ? 0.75 : 1 }]}
        >
          {state.kind === "idle" ? <PlayButton /> : <ActivityIndicator color={palette.muted} />}
        </Tappable>
        {state.kind === "loading" ? (
          <View style={[local.track, { backgroundColor: palette.overlay }]}>
            <View style={[local.bar, { width: `${part * 100}%`, backgroundColor: palette.accent }]} />
          </View>
        ) : null}
      </Frame>
      <Caption name={name} detail={detail} />
    </View>
  );
}

const local = StyleSheet.create({
  card: { gap: 6 },
  room: { width: "100%", minWidth: 200 },
  frame: {
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
  },
  cover: { alignItems: "center", justifyContent: "center" },
  // Dark on any frame, so the button reads over a white recording as well as a black one.
  play: {
    width: 56,
    height: 56,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 28,
    backgroundColor: "rgba(0, 0, 0, 0.62)",
  },
  track: { position: "absolute", left: 0, right: 0, bottom: 0, height: 3 },
  bar: { height: 3 },
  caption: { flexDirection: "row", alignItems: "center", gap: 6 },
  name: { ...type.caption, flexShrink: 1 },
  detail: { ...type.caption, fontVariant: ["tabular-nums"] },
  failed: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    minHeight: TAP,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
    borderRadius: radius.md,
  },
  failedText: { flexShrink: 1 },
  failedName: { ...type.meta },
});
