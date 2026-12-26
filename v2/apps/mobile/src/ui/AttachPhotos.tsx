import * as Clipboard from "expo-clipboard";
import { type ReactNode, useEffect, useId, useState } from "react";
import { AppState, Image, ScrollView, StyleSheet, Text, View } from "react-native";

import { MAX_ATTACHMENTS, type PhotoDraft } from "../lib/attachments.js";
import { changePhotoDraft, usePhotoDraft } from "../lib/drafts.js";
import { radius, space, type, usePalette } from "../theme.js";
import { Sheet, SheetOption, Tappable } from "./components.js";
import { Icon } from "./Icon.js";
import { pastePhoto, pickPhotos, takePhoto } from "./photos.js";

type Source = "library" | "camera" | "paste";

/**
 * Photos picked for one message, and the sheet that adds more from the library, the camera, or the clipboard. A
 * text box cannot take a pasted image on a phone, so a copied image comes in through Paste instead. With `draftKey`
 * they stay when the screen closes, like the words typed there. `more` adds the screen's own choices to the sheet.
 */
export function usePhotoDrafts(
  onError: (message: string | undefined) => void,
  draftKey?: string,
  more?: (close: () => void, photos: readonly PhotoDraft[]) => ReactNode,
) {
  const own = useId();
  const key = draftKey ?? own;
  const photos = usePhotoDraft(key);
  const setPhotos = (change: (current: readonly PhotoDraft[]) => readonly PhotoDraft[]) =>
    changePhotoDraft(key, change);
  useEffect(() => () => changePhotoDraft(own, () => []), [own]);
  const [attaching, setAttaching] = useState(false);
  const [open, setOpen] = useState(false);
  const room = Math.max(0, MAX_ATTACHMENTS - photos.length);
  const attach = async (source: Source) => {
    setOpen(false);
    setAttaching(true);
    onError(undefined);
    const outcome =
      source === "library"
        ? await pickPhotos(room, photos.length)
        : source === "camera"
          ? await takePhoto(photos.length)
          : await pastePhoto(photos.length);
    setAttaching(false);
    if ("error" in outcome) onError(outcome.error);
    else if (outcome.photos.length > 0) {
      setPhotos((current) => [...current, ...outcome.photos].slice(0, MAX_ATTACHMENTS));
    }
  };
  return {
    photos,
    attaching,
    room,
    remove: (id: string) => setPhotos((current) => current.filter((photo) => photo.id !== id)),
    clear: () => setPhotos(() => []),
    /** Puts files back that a message was going to carry, ahead of the ones picked since. */
    restore: (files: readonly PhotoDraft[]) => setPhotos((current) => [...files, ...current]),
    openSheet: () => setOpen(true),
    paste: () => void attach("paste"),
    sheet: (
      <Sheet
        visible={open}
        title="Attach photos"
        subtitle={`Up to ${room} more with this message. They are sent smaller, as JPEG.`}
        onClose={() => setOpen(false)}
      >
        <SheetOption
          icon="image"
          label="Photo library"
          description="Pick photos or screenshots from this phone."
          onPress={() => void attach("library")}
        />
        <SheetOption
          icon="camera"
          label="Take a photo"
          description="Use the camera, for a screen or a sketch."
          onPress={() => void attach("camera")}
        />
        <SheetOption
          icon="copy"
          label="Paste image"
          description="The image you copied last, from any app."
          onPress={() => void attach("paste")}
        />
        {more?.(() => setOpen(false), photos)}
      </Sheet>
    ),
  };
}

/** Whether the clipboard holds an image, checked while `active` (the message box has focus) and on return to the app. */
export function useClipboardImage(focused: boolean): boolean {
  const [has, setHas] = useState(false);
  // Tapping the paste button takes focus off the box, so the offer stays a few seconds after it loses focus.
  const [active, setActive] = useState(focused);
  useEffect(() => {
    if (focused) {
      setActive(true);
      return undefined;
    }
    const timer = setTimeout(() => setActive(false), 5_000);
    return () => clearTimeout(timer);
  }, [focused]);
  useEffect(() => {
    if (!active) {
      setHas(false);
      return undefined;
    }
    let live = true;
    const check = () =>
      void Clipboard.hasImageAsync()
        .then((value) => {
          if (live) setHas(value);
        })
        .catch(() => {});
    check();
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") check();
    });
    return () => {
      live = false;
      subscription.remove();
    };
  }, [active]);
  return has;
}

/** Offers the copied image above the message box, since a phone's text box cannot paste one. */
export function PasteImageButton({ onPress, disabled }: { onPress: () => void; disabled?: boolean }) {
  const palette = usePalette();
  return (
    <Tappable
      accessibilityRole="button"
      accessibilityLabel="Paste the copied image"
      disabled={disabled}
      onPress={onPress}
      focusRadius={radius.round}
      style={({ pressed }) => [
        local.paste,
        { backgroundColor: pressed ? palette.overlay : palette.raised, borderColor: palette.border },
      ]}
    >
      <Icon name="image" size={15} color={palette.text} />
      <Text style={[local.pasteText, { color: palette.text }]}>Paste image</Text>
    </Tappable>
  );
}

/** The picked photos above a message box, each with a button that takes it off. */
export function PhotoStrip({
  photos,
  attaching,
  onRemove,
}: {
  photos: readonly PhotoDraft[];
  attaching: boolean;
  onRemove: (id: string) => void;
}) {
  const palette = usePalette();
  if (photos.length === 0 && !attaching) return null;
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={local.photos}
    >
      {photos.map((photo) => (
        <View key={photo.id} style={local.photo}>
          {photo.mimeType === "text/plain" ? (
            <View style={[local.thumb, local.file, { backgroundColor: palette.well }]}>
              <Text style={[local.fileName, { color: palette.muted }]} numberOfLines={3}>
                {photo.name}
              </Text>
            </View>
          ) : (
            <Image
              source={{ uri: photo.uri }}
              style={[local.thumb, { backgroundColor: palette.well }]}
              accessibilityLabel={photo.name}
            />
          )}
          <Tappable
            accessibilityRole="button"
            accessibilityLabel={`Remove ${photo.name}`}
            hitSlop={10}
            focusRadius={12}
            onPress={() => onRemove(photo.id)}
            style={[local.remove, { backgroundColor: palette.canvas, borderColor: palette.borderStrong }]}
          >
            <Icon name="x" size={13} color={palette.text} strokeWidth={2.25} />
          </Tappable>
        </View>
      ))}
      {attaching ? (
        <View
          style={[local.thumb, local.loading, { backgroundColor: palette.well }]}
          accessibilityLabel="Preparing photos"
        >
          <Icon name="image" size={20} color={palette.dim} />
        </View>
      ) : null}
    </ScrollView>
  );
}

const local = StyleSheet.create({
  paste: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "flex-start",
    gap: space.xs + 2,
    minHeight: 36,
    paddingHorizontal: space.md,
    borderRadius: radius.round,
    borderWidth: StyleSheet.hairlineWidth,
  },
  pasteText: { ...type.footnote, fontWeight: "600" },
  photos: { gap: space.sm, paddingHorizontal: space.xs, paddingTop: space.xs, paddingBottom: space.xs },
  photo: { paddingTop: 6, paddingRight: 6 },
  thumb: { width: 60, height: 60, borderRadius: radius.sm + 2 },
  file: { justifyContent: "center", padding: space.xs },
  fileName: { ...type.caption },
  loading: { alignItems: "center", justifyContent: "center", marginTop: 6 },
  remove: {
    position: "absolute",
    top: 0,
    right: 0,
    width: 24,
    height: 24,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
});
