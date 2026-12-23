import { FileDataResult, ThreadAttachmentData } from "@zli-v2/contracts";
import { nativeImage } from "electron";

/** Wide enough to zoom into a screenshot on a phone, and a fraction of what the original weighs. */
const MAX_SIDE = 1_600;
const JPEG_QUALITY = 82;
/** Smaller files go as they are: they already load quickly. */
const SHRINK_FROM_BYTES = 200 * 1024;

/**
 * The answer to thread.attachment.read, files.readData, or files.readImage with its picture made smaller.
 * A phone decrypts every byte in JavaScript, so a 5 MB screenshot would hold its screen up for seconds.
 * GIF and WebP keep their bytes: Electron cannot resize them.
 */
export function shrinkForPhone(result: unknown): unknown {
  const parsed = ThreadAttachmentData.safeParse(result);
  const data = parsed.success ? parsed.data : FileDataResult.safeParse(result).data;
  if (!data) return result;
  const { mimeType, size, dataBase64 } = data;
  if (size < SHRINK_FROM_BYTES || (mimeType !== "image/png" && mimeType !== "image/jpeg")) return result;
  const image = nativeImage.createFromBuffer(Buffer.from(dataBase64, "base64"));
  if (image.isEmpty()) return result;
  const { width, height } = image.getSize();
  const scale = Math.min(1, MAX_SIDE / Math.max(width, height));
  const fitted = scale < 1 ? image.resize({ width: Math.max(1, Math.round(width * scale)), quality: "best" }) : image;
  const bytes = fitted.toJPEG(JPEG_QUALITY);
  if (bytes.length === 0 || bytes.length >= size) return result;
  return { ...data, mimeType: "image/jpeg", size: bytes.length, dataBase64: bytes.toString("base64") };
}
