import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { freePorts, RunPreviews } from "./RunPreviews.js";

const one = "00000000-0000-4000-8000-000000000001";
const two = "00000000-0000-4000-8000-000000000002";
const preview = (worktreeId: string, change = {}) => ({
  worktreeId,
  url: "http://localhost:5173/",
  bounds: { x: 10, y: 20, width: 320, height: 600 },
  pageWidth: 1280,
  visible: true,
  ...change,
});

function setup() {
  const views: ReturnType<typeof createView>[] = [];
  const partitions: string[] = [];
  function createView() {
    const listeners = new Map<string, (...args: unknown[]) => void>();
    return {
      listeners,
      setBounds: vi.fn(),
      setVisible: vi.fn(),
      webContents: {
        loadURL: vi.fn(async () => undefined),
        reload: vi.fn(),
        setZoomFactor: vi.fn(),
        setWindowOpenHandler: vi.fn(),
        on: (event: string, listener: (...args: unknown[]) => void) => void listeners.set(event, listener),
        isDestroyed: () => false,
        close: vi.fn(),
      },
    };
  }
  const removed: unknown[] = [];
  const previews = new RunPreviews({
    createView: () => {
      const view = createView();
      views.push(view);
      return view;
    },
    addView: () => undefined,
    removeView: (view) => removed.push(view),
    sessionModule: {
      fromPartition: (partition) => {
        partitions.push(partition);
        return {
          setPermissionRequestHandler: () => undefined,
          setPermissionCheckHandler: () => undefined,
          clearStorageData: async () => undefined,
          clearCache: async () => undefined,
        };
      },
    },
    zoomFactor: () => 1,
  });
  return { previews, views, partitions, removed };
}

describe("RunPreviews", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("opens each run in its own in-memory session, scaled to the page width", () => {
    const { previews, views, partitions } = setup();
    previews.set({ previews: [preview(one), preview(two)] });
    expect(new Set(partitions).size).toBe(2);
    expect(partitions.some((partition) => partition.startsWith("persist:"))).toBe(false);
    expect(views[0]?.setBounds).toHaveBeenCalledWith({ x: 10, y: 20, width: 320, height: 600 });
    expect(views[0]?.webContents.setZoomFactor).toHaveBeenCalledWith(0.25);
  });

  it("moves and hides a page without loading it again, and closes one left out", () => {
    const { previews, views, removed } = setup();
    previews.set({ previews: [preview(one), preview(two)] });
    previews.set({ previews: [preview(one, { visible: false })] });
    expect(views).toHaveLength(2);
    expect(views[0]?.webContents.loadURL).toHaveBeenCalledTimes(1);
    expect(views[0]?.setVisible).toHaveBeenLastCalledWith(false);
    expect(removed).toEqual([views[1]]);
    expect(views[1]?.webContents.close).toHaveBeenCalled();
  });

  it("tries again when the server is not answering yet, and stops once closed", () => {
    const { previews, views } = setup();
    previews.set({ previews: [preview(one)] });
    const fail = () => views[0]?.listeners.get("did-fail-load")?.({}, -102, "refused", "", true);
    fail();
    vi.advanceTimersByTime(1_000);
    expect(views[0]?.webContents.loadURL).toHaveBeenCalledTimes(2);
    fail();
    previews.closeAll();
    vi.advanceTimersByTime(5_000);
    expect(views[0]?.webContents.loadURL).toHaveBeenCalledTimes(2);
  });

  it("refuses addresses off this machine", () => {
    const { previews, views } = setup();
    expect(() => previews.set({ previews: [preview(one, { url: "https://example.com/" })] })).toThrow();
    expect(views).toHaveLength(0);
  });
});

describe("freePorts", () => {
  it("finds different ports", async () => {
    expect(new Set(await freePorts(4)).size).toBe(4);
  });
});
