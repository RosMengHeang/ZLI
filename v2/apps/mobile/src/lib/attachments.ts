import type { AttachmentMimeType, HeldFile, HeldMessage } from "@zli-v2/contracts";

/** The desktop takes up to eight attachments with each message. */
export const MAX_ATTACHMENTS = 8;

/** Phone photos are far larger than an agent needs, and each message travels in one frame. */
export const PHOTO_MAX_SIDE = 1600;
export const PHOTO_QUALITY = 0.7;

export type PhotoDraft = {
  id: string;
  /** A local file for the preview. */
  uri: string;
  name: string;
  dataBase64: string;
  /** Unset for a photo from this phone, which is saved as a JPEG. */
  mimeType?: AttachmentMimeType;
};

/** The resize that brings the longer side down to `max`, or nothing when the photo already fits. */
export function fitWithin(
  width: number,
  height: number,
  max: number = PHOTO_MAX_SIDE,
): { width: number } | { height: number } | undefined {
  if (width <= max && height <= max) return undefined;
  return width >= height ? { width: max } : { height: max };
}

/** A file name that says it is a JPEG, since every photo is saved as one before it is sent. */
export function photoName(fileName: string | null | undefined, index: number): string {
  const base = (fileName ?? "")
    .split(/[\\/]/u)
    .at(-1)
    ?.replace(/\.[^.]+$/u, "")
    .replace(/[^\w .-]+/gu, "-")
    .trim()
    .slice(0, 120);
  return `${base || `photo-${index + 1}`}.jpg`;
}

export function attachmentUploads(photos: readonly PhotoDraft[]): HeldFile[] {
  return photos.map((photo) => ({
    name: photo.name,
    mimeType: photo.mimeType ?? "image/jpeg",
    dataBase64: photo.dataBase64,
  }));
}

/** What a message box holds: the draft and the files picked for it. */
export type BoxContent = { text: string; photos: PhotoDraft[] };

/** Puts messages that were not sent after all back in the box, before what is there. */
export function withHeld(box: BoxContent, held: readonly HeldMessage[], newId: () => string): BoxContent {
  const files = held.flatMap((message) => message.files ?? []);
  return {
    text: [...held.map((message) => message.text), box.text].filter(Boolean).join("\n\n"),
    photos: [
      ...files.map((file) => ({ id: newId(), uri: `data:${file.mimeType};base64,${file.dataBase64}`, ...file })),
      ...box.photos,
    ],
  };
}
