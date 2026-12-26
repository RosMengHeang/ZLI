// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";

import type { ZliBridge } from "./bridge.js";
import { adoptFrameBridge } from "./frameEntry.js";
import { isMachineFrame, onFrameFocus, reportFrameFocus } from "./frameMode.js";

type Page = Window & typeof globalThis;
const page = (search: string, parent?: object) => {
  const made = { location: { search }, document: document.implementation.createHTMLDocument() } as unknown as Page;
  return Object.assign(made, { parent: parent ?? made });
};

afterEach(() => {
  delete window.zli;
});

describe("a machine's page inside this window", () => {
  const handed = { name: "box" } as unknown as ZliBridge;

  it("runs on the bridge its parent made for that machine", () => {
    const framed = page("?machine=ssh%3Abox", { __zliFrames: { "ssh:box": handed } });
    adoptFrameBridge(framed);
    expect(framed.zli).toBe(handed);
    expect(framed.document.documentElement.classList.contains("is-machine-frame")).toBe(true);
  });

  it("changes nothing for the window's own page, whatever its address says", () => {
    const own = page("?machine=ssh%3Abox");
    adoptFrameBridge(own);
    expect([own.zli, isMachineFrame(own)]).toEqual([undefined, false]);
  });

  it("tells only a parent page which chat it shows", () => {
    const heard = vi.fn();
    const off = onFrameFocus(heard);
    reportFrameFocus("chat");
    off();
    expect(heard).not.toHaveBeenCalled();
  });
});
