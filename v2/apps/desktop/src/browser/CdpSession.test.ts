import { describe, expect, it } from "vitest";

import { CdpSession, type ElectronDebuggerLike } from "./CdpSession.js";

describe("CdpSession", () => {
  it("attaches once, correlates command calls, and forwards protocol events", async () => {
    const messages = new Set<(event: unknown, method: string, params: unknown) => void>();
    const commands: string[] = [];
    const debuggerLike: ElectronDebuggerLike = {
      attach: async () => undefined,
      detach: async () => undefined,
      sendCommand: async (method) => {
        commands.push(method);
        return { ok: true };
      },
      on: (_event, listener) => {
        messages.add(listener);
      },
      removeListener: (_event, listener) => {
        messages.delete(listener);
      },
    };
    const session = new CdpSession(debuggerLike);
    const received: unknown[] = [];
    session.onMessage((method, params) => received.push({ method, params }));
    await session.start();
    await session.start();
    for (const listener of messages) listener({}, "Runtime.consoleAPICalled", { type: "log" });
    expect(commands).toEqual(["Browser.getVersion"]);
    expect(received).toEqual([{ method: "Runtime.consoleAPICalled", params: { type: "log" } }]);
    await session.send("Page.enable");
    expect(commands).toEqual(["Browser.getVersion", "Page.enable"]);
  });

  it("attaches once for commands sent at the same time, and tries again after a failed attach", async () => {
    let attached = 0;
    let refuse = true;
    const session = new CdpSession({
      attach: async () => {
        attached += 1;
        if (refuse) throw new Error("Target closed");
      },
      detach: () => undefined,
      sendCommand: async () => ({}),
      on: () => undefined,
      removeListener: () => undefined,
    });
    await expect(session.start()).rejects.toThrow("Target closed");
    refuse = false;
    await Promise.all([session.send("Page.enable"), session.send("Runtime.enable"), session.start()]);
    expect(attached).toBe(2);
  });

  it("is busy while a command runs and while a second listener watches", async () => {
    let answer: (value: unknown) => void = () => undefined;
    const session = new CdpSession({
      attach: () => undefined,
      detach: () => undefined,
      sendCommand: (method) =>
        method === "Page.enable" ? new Promise((resolve) => (answer = resolve)) : Promise.resolve({}),
      on: () => undefined,
      removeListener: () => undefined,
    });
    session.onMessage(() => undefined);
    await session.start();
    const command = session.send("Page.enable");
    await Promise.resolve();
    expect(session.activity.busy).toBe(true);
    answer({});
    await command;
    expect(session.activity.busy).toBe(false);
    const stop = session.onMessage(() => undefined);
    expect(session.activity.busy).toBe(true);
    stop();
    expect(session.activity.busy).toBe(false);
  });

  describe("while drawing", () => {
    const recorder = () => {
      const casts: string[] = [];
      const session = new CdpSession({
        attach: () => undefined,
        detach: () => undefined,
        sendCommand: async (method, params) => {
          if (method === "Page.startScreencast")
            casts.push((params?.everyNthFrame as number) > 1 ? "start silent" : "start phone");
          if (method === "Page.stopScreencast") casts.push("stop");
          return {};
        },
        on: () => undefined,
        removeListener: () => undefined,
      });
      return { casts, session };
    };
    const phone = { format: "jpeg", everyNthFrame: 1 };
    const held = () => {
      let release: () => void = () => undefined;
      const work = new Promise<void>((resolve) => (release = resolve));
      return { release: () => release(), work: () => work };
    };

    it("runs one silent screencast for every capture under way and stops it after the last", async () => {
      const { casts, session } = recorder();
      const [first, second] = [held(), held()];
      const captures = [session.whileDrawing(first.work), session.whileDrawing(second.work)];
      await session.start();
      first.release();
      await captures[0];
      expect(casts).toEqual(["start silent"]);
      second.release();
      await captures[1];
      expect(casts).toEqual(["start silent", "stop"]);
    });

    it("stops the screencast when the capture fails, and passes the failure on", async () => {
      const { casts, session } = recorder();
      await expect(session.whileDrawing(() => Promise.reject(new Error("closed")))).rejects.toThrow("closed");
      expect(casts).toEqual(["start silent", "stop"]);
    });

    it("leaves a phone's screencast alone", async () => {
      const { casts, session } = recorder();
      await session.send("Page.startScreencast", phone);
      await session.whileDrawing(async () => undefined);
      expect(casts).toEqual(["start phone"]);
    });

    // Started over the silent one, a phone's screencast opened with a 16-pixel picture.
    it("makes way for a phone that joins during the capture, and keeps its screencast", async () => {
      const { casts, session } = recorder();
      await session.whileDrawing(() => session.send("Page.startScreencast", phone));
      expect(casts).toEqual(["start silent", "stop", "start phone"]);
    });

    it("keeps the page drawing for a capture when the phone leaves during it", async () => {
      const { casts, session } = recorder();
      await session.send("Page.startScreencast", phone);
      await session.whileDrawing(() => session.send("Page.stopScreencast"));
      expect(casts).toEqual(["start phone", "stop", "start silent", "stop"]);
    });

    it("still captures when the page has no screencast to give", async () => {
      const session = new CdpSession({
        attach: () => undefined,
        detach: () => undefined,
        sendCommand: (method) => {
          if (method.endsWith("Screencast")) throw new Error("destroyed");
          return Promise.resolve({});
        },
        on: () => undefined,
        removeListener: () => undefined,
      });
      expect(await session.whileDrawing(async () => "picture")).toBe("picture");
    });
  });
});
