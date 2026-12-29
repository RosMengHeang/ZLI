import { describe, expect, it, vi } from "vitest";

import { sizeLabel, type VideoStore, Videos } from "./videos.js";

const CHUNK = 4;

/** A desktop with one video, read in parts of four bytes. */
function desktop(first: string) {
  let content = first;
  let version = "v1";
  const offsets: number[] = [];
  return {
    offsets,
    change(next: string) {
      content = next;
      version = "v2";
    },
    link: {
      command: async (command: Record<string, unknown>) => {
        const offset = Number(command.offset);
        if (command.path === "gone.mp4") return { commandId: "c", accepted: false, error: "No such file" } as never;
        offsets.push(offset);
        const bytes = content;
        return {
          commandId: "c",
          accepted: true,
          result: {
            mimeType: "video/mp4",
            size: bytes.length,
            version,
            offset,
            dataBase64: btoa(bytes.slice(offset, offset + CHUNK)),
          },
        } as never;
      },
    },
  };
}

function memoryStore() {
  const files = new Map<string, string>();
  const clear = vi.fn();
  const store: VideoStore = {
    clear,
    create(name) {
      files.set(name, "");
      return {
        uri: `file:///${name}`,
        write: async (bytes) => void files.set(name, files.get(name) + new TextDecoder().decode(bytes)),
        close() {},
        remove: () => void files.delete(name),
      };
    },
  };
  return { files, clear, store };
}

describe("videos", () => {
  it("asks for the size without loading, then joins the parts into one file", async () => {
    const { files, clear, store } = memoryStore();
    const { link, offsets } = desktop("0123456789");
    const videos = new Videos(store);
    expect(videos.state("w", "a.mp4").kind).toBe("new");
    await videos.check(link, "w", "a.mp4");
    expect(videos.state("w", "./a.mp4")).toEqual({ kind: "idle", size: 10 });
    expect(files.size).toBe(0);

    await videos.load(link, "w", "a.mp4");
    expect(offsets.slice(1)).toEqual([0, 4, 8]);
    expect(videos.state("w", "a.mp4")).toEqual({ kind: "ready", size: 10, uri: "file:///1.mp4" });
    expect([...files]).toEqual([["1.mp4", "0123456789"]]);
    await videos.load(link, "w", "b.webm");
    expect(clear).toHaveBeenCalledTimes(1);
    expect([...files.keys()]).toEqual(["1.mp4", "2.webm"]);
  });

  it("keeps a copy that is still current and drops one recorded again", async () => {
    const { files, store } = memoryStore();
    const { link, change } = desktop("one");
    const videos = new Videos(store);
    await videos.load(link, "w", "a.mp4");
    await videos.check(link, "w", "a.mp4");
    expect(videos.state("w", "a.mp4").kind).toBe("ready");
    change("second");
    await videos.check(link, "w", "a.mp4");
    expect(videos.state("w", "a.mp4")).toEqual({ kind: "idle", size: 6 });
    expect(files.size).toBe(0);
  });

  it("leaves no half file when the video changes on the way", async () => {
    const { files, store } = memoryStore();
    const { link, change, offsets } = desktop("0123456789");
    const videos = new Videos(store);
    videos.subscribe(() => {
      if (offsets.length === 1) change("abcdefghij");
    });
    await videos.load(link, "w", "a.mp4");
    expect(videos.state("w", "a.mp4")).toMatchObject({ kind: "failed" });
    expect(files.size).toBe(0);
  });

  it("stops quietly and loads again from the start", async () => {
    const { files, store } = memoryStore();
    const { link } = desktop("0123456789");
    const videos = new Videos(store);
    const load = videos.load(link, "w", "a.mp4");
    await new Promise((resolve) => setTimeout(resolve, 0));
    videos.stop("w", "a.mp4");
    await load;
    expect(files.size).toBeLessThanOrEqual(1);
    await videos.load(link, "w", "a.mp4");
    expect(videos.state("w", "a.mp4").kind).toBe("ready");
    expect([...files.values()]).toEqual(["0123456789"]);
  });

  it("says why a video cannot be read, and refuses one too large for a phone", async () => {
    const { store } = memoryStore();
    const { link } = desktop("x");
    const videos = new Videos(store);
    await videos.check(link, "w", "gone.mp4");
    expect(videos.state("w", "gone.mp4").kind).toBe("failed");
    const huge = {
      command: async () =>
        ({
          commandId: "c",
          accepted: true,
          result: { mimeType: "video/mp4", size: 300 * 1024 * 1024, version: "v", offset: 0, dataBase64: "AAAA" },
        }) as never,
    };
    await videos.load(huge, "w", "huge.mp4");
    expect(videos.state("w", "huge.mp4")).toMatchObject({ error: expect.stringContaining("300 MB") });
  });

  it("keeps the five newest files", async () => {
    const { files, store } = memoryStore();
    const { link } = desktop("one");
    const videos = new Videos(store);
    for (let index = 0; index < 7; index += 1) await videos.load(link, "w", `${index}.mp4`);
    expect(files.size).toBe(5);
    expect(videos.state("w", "0.mp4").kind).toBe("idle");
    expect(videos.state("w", "6.mp4").kind).toBe("ready");
  });

  it("labels sizes", () => {
    expect([sizeLabel(200), sizeLabel(2.5 * 1024 * 1024), sizeLabel(40 * 1024 * 1024)]).toEqual([
      "1 KB",
      "2.5 MB",
      "40 MB",
    ]);
  });
});
