import { MAX_PHONE_FILE_BYTES } from "@zli-v2/remote-protocol";
import * as Clipboard from "expo-clipboard";
import { Directory, File, Paths } from "expo-file-system";
import { ImageManipulator, SaveFormat } from "expo-image-manipulator";
import * as ImagePicker from "expo-image-picker";

import { fitWithin, MAX_ATTACHMENTS, PHOTO_QUALITY, type PhotoDraft, photoName } from "../lib/attachments.js";
import type { RemoteLink } from "../lib/link.js";
import { newId } from "../platform.js";

/** With both, some were read and the rest were not. */
export type PhotoOutcome = { photos: PhotoDraft[]; error?: string } | { photos?: undefined; error: string };

async function prepare(assets: readonly ImagePicker.ImagePickerAsset[], startIndex: number): Promise<PhotoDraft[]> {
  const photos: PhotoDraft[] = [];
  for (const [index, asset] of assets.entries()) {
    const context = ImageManipulator.manipulate(asset.uri);
    const resize = fitWithin(asset.width, asset.height);
    if (resize) context.resize(resize);
    const image = await context.renderAsync();
    const saved = await image.saveAsync({ format: SaveFormat.JPEG, compress: PHOTO_QUALITY, base64: true });
    if (!saved.base64) continue;
    photos.push({
      id: newId(),
      uri: saved.uri,
      name: photoName(asset.fileName, startIndex + index),
      dataBase64: saved.base64,
    });
  }
  return photos;
}

function failure(cause: unknown, fallback: string): PhotoOutcome {
  return { error: cause instanceof Error && cause.message ? cause.message : fallback };
}

/** Opens the system photo picker. Android's picker needs no permission; iOS asks once. */
export async function pickPhotos(limit: number, startIndex: number): Promise<PhotoOutcome> {
  try {
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ["images"],
      allowsMultipleSelection: limit > 1,
      selectionLimit: limit,
      quality: 1,
    });
    if (result.canceled) return { photos: [] };
    return { photos: await prepare(result.assets.slice(0, limit), startIndex) };
  } catch (cause) {
    return failure(cause, "The photos could not be read.");
  }
}

export async function takePhoto(startIndex: number): Promise<PhotoOutcome> {
  try {
    const permission = await ImagePicker.requestCameraPermissionsAsync();
    if (!permission.granted) {
      return { error: "ZLI Remote cannot use the camera. Allow it in the phone's settings to take a photo." };
    }
    const result = await ImagePicker.launchCameraAsync({ mediaTypes: ["images"], quality: 1 });
    if (result.canceled) return { photos: [] };
    return { photos: await prepare(result.assets.slice(0, 1), startIndex) };
  } catch (cause) {
    return failure(cause, "The photo could not be taken.");
  }
}

const MEGABYTE = 1024 * 1024;
/** Text this small goes inside the message when the desktop is too old to keep documents. */
const MAX_INLINE_TEXT = 200 * 1024;

/**
 * The name the person sees for a picked file. Android names one by its address, such as "document:52", with no file
 * type. A copy put in a folder gets the real name, so it is read from there.
 */
async function pickedName(file: File): Promise<string> {
  if (!file.uri.startsWith("content:")) return file.name;
  const folder = new Directory(Paths.cache, `picked-${newId()}`);
  try {
    folder.create();
    await file.copy(folder);
    return folder.list()[0]?.name ?? file.name;
  } catch {
    return file.name;
  } finally {
    if (folder.exists) folder.delete();
  }
}

/**
 * Opens the phone's file picker and puts each picked document on the computer, where the agent opens it by its path.
 * An older desktop cannot keep one, so there only plain text goes, inside the message.
 */
export async function pickDocuments(
  link: Pick<RemoteLink, "saveFile" | "getSnapshot">,
  limit: number,
): Promise<PhotoOutcome> {
  const photos: PhotoDraft[] = [];
  try {
    const picked = await File.pickFileAsync({ multipleFiles: true });
    if (picked.canceled) return { photos };
    const keeps = link.getSnapshot().capabilities.files;
    if (picked.result.length > limit) return { error: `Pick up to ${limit} more. A message takes ${MAX_ATTACHMENTS}.` };
    for (const file of picked.result) {
      const { size } = file;
      // Finding the name copies the file, so a file too large to send is refused first.
      if (size > MAX_PHONE_FILE_BYTES)
        return { photos, error: `A file is over ${MAX_PHONE_FILE_BYTES / MEGABYTE} MB, the most a phone can send.` };
      const name = await pickedName(file);
      if (size === 0) return { photos, error: `${name} is empty.` };
      const dataBase64 = await file.base64();
      const draft = { id: newId(), uri: file.uri, name };
      if (keeps) {
        const answer = await link.saveFile(name, dataBase64);
        if ("error" in answer) return { photos, error: `${name} was not attached. ${answer.error}` };
        photos.push({ ...draft, dataBase64: "", path: answer.path });
      } else if (size <= MAX_INLINE_TEXT && (file.type?.startsWith("text/") || TEXT_NAME.test(name)))
        photos.push({ ...draft, dataBase64, mimeType: "text/plain" });
      else return { photos, error: "Update ZLI on the desktop to attach documents. Text files work already." };
    }
    return { photos };
  } catch (cause) {
    return { photos, error: cause instanceof Error && cause.message ? cause.message : "The file could not be read." };
  }
}

const TEXT_NAME = /\.(?:txt|md|csv|json|ya?ml|log|xml|html?|css|[jt]sx?|py|sql|toml|ini)$/iu;

/** The image on the clipboard, made ready to send like a picked photo; none when the clipboard holds no image. */
export async function pastePhoto(startIndex: number): Promise<PhotoOutcome> {
  try {
    if (!(await Clipboard.hasImageAsync())) {
      return { error: "There is no image on the clipboard. Copy one, then paste it here." };
    }
    const clip = await Clipboard.getImageAsync({ format: "jpeg", jpegQuality: 1 });
    if (!clip) return { error: "The copied image could not be read." };
    const context = ImageManipulator.manipulate(clip.data);
    const resize = fitWithin(clip.size.width, clip.size.height);
    if (resize) context.resize(resize);
    const image = await context.renderAsync();
    const saved = await image.saveAsync({ format: SaveFormat.JPEG, compress: PHOTO_QUALITY, base64: true });
    if (!saved.base64) return { error: "The copied image could not be read." };
    return {
      photos: [{ id: newId(), uri: saved.uri, name: photoName(undefined, startIndex), dataBase64: saved.base64 }],
    };
  } catch (cause) {
    return failure(cause, "The copied image could not be pasted.");
  }
}
