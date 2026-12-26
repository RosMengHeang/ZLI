import { ImageManipulator, SaveFormat } from "expo-image-manipulator";
import { createVideoPlayer } from "expo-video";
import { Platform } from "react-native";

export interface VideoCover {
  uri: string;
  ratio: number;
}

const covers = new Map<string, Promise<VideoCover | undefined>>();

async function draw(uri: string): Promise<VideoCover | undefined> {
  // expo-video opens an Android file by its address without decoding it, so an escaped folder name is never found.
  const player = createVideoPlayer(Platform.OS === "android" ? decodeURIComponent(uri) : uri);
  try {
    const [frame] = await player.generateThumbnailsAsync([0], { maxWidth: 960, maxHeight: 960 });
    if (!frame || frame.width <= 0 || frame.height <= 0) return undefined;
    const picture = await ImageManipulator.manipulate(frame).renderAsync();
    const saved = await picture.saveAsync({ format: SaveFormat.JPEG, compress: 0.8 });
    return { uri: saved.uri, ratio: frame.width / frame.height };
  } catch {
    return undefined;
  } finally {
    player.release();
  }
}

/**
 * The first frame of a video file, as a picture. Android's player draws nothing until it plays, and a picture also
 * lets a chat hold many videos without a decoder for each.
 */
export function videoCover(uri: string): Promise<VideoCover | undefined> {
  let cover = covers.get(uri);
  if (!cover) {
    cover = draw(uri);
    covers.set(uri, cover);
  }
  return cover;
}
