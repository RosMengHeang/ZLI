import { Directory, File, Paths } from "expo-file-system";

import { type VideoStore, Videos } from "./lib/videos.js";

const store: VideoStore = {
  clear() {
    const folder = new Directory(Paths.cache, "videos");
    if (folder.exists) folder.delete();
  },
  create(name) {
    const file = new File(Paths.cache, "videos", name);
    file.create({ intermediates: true, overwrite: true });
    const handle = file.open();
    let open = true;
    return {
      uri: file.uri,
      write: (bytes) => handle.writeBytes(bytes),
      close() {
        if (open) handle.close();
        open = false;
      },
      remove() {
        if (file.exists) file.delete();
      },
    };
  },
};

/** Videos the desktop sent, on disk while the app runs. The player reads files, not memory. */
export const videos = new Videos(store);
