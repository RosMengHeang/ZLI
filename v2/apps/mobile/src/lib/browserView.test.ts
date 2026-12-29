import { describe, expect, it, vi } from "vitest";

vi.mock("expo", () => ({
  requireOptionalNativeModule: () => null,
  requireNativeView: () => null,
}));

import {
  addressHost,
  addressUrl,
  coast,
  loadFailure,
  pagePoint,
  placePage,
  sameAddress,
  textParts,
  typedChange,
} from "./browserView.js";

const phone = { width: 390, height: 700 };

describe("where a streamed page is drawn", () => {
  it("fits the whole page at the top, and maps fingers to it", () => {
    const page = { width: 780, height: 700 };
    const placed = placePage(page, phone);
    expect(placed).toEqual({ scale: 0.5, left: 0, top: 0 });
    expect(pagePoint({ x: 195, y: 175 }, page, placed)).toEqual({ x: 390, y: 350 });
    expect(pagePoint({ x: 195, y: 400 }, page, placed)).toBeUndefined();
  });

  it("keeps the page's size when the keyboard opens and brings the tapped field into view", () => {
    const room = { width: 390, height: 300 };
    expect(placePage(phone, room, phone, { x: 0, y: 40 })).toMatchObject({ scale: 1, top: 0 });
    expect(placePage(phone, room, phone, { x: 0, y: 350 })).toMatchObject({ scale: 1, top: -200 });
    const low = placePage(phone, room, phone, { x: 0, y: 690 });
    expect(low).toMatchObject({ scale: 1, top: -400 });
    expect(pagePoint({ x: 10, y: 290 }, phone, low)).toEqual({ x: 10, y: 690 });
  });
});

describe("scrolling and typing", () => {
  it("coasts to a stop within a few seconds", () => {
    let speed = 3;
    let steps = 0;
    while (speed !== 0) {
      speed = coast(speed, 32);
      steps += 1;
    }
    expect(steps * 32).toBeLessThan(3_000);
  });

  it("sends only what changed, whole characters at a time", () => {
    expect(typedChange("", "h")).toEqual({ erase: 0, text: "h" });
    expect(typedChange("teh", "the ")).toEqual({ erase: 2, text: "he " });
    expect(typedChange("hi😀", "hi")).toEqual({ erase: 1, text: "" });
    expect(typedChange("same", "same")).toEqual({ erase: 0, text: "" });
  });

  it("erases an emoji made of several characters with one key, and a joined accent on its own", () => {
    for (const emoji of ["👨‍👩‍👧", "👍🏽", "🇰🇭", "❤️", "1️⃣", "🏴󠁧󠁢󠁥󠁮󠁧󠁿"])
      expect(typedChange(`hi${emoji}`, "hi"), emoji).toEqual({ erase: 1, text: "" });
    expect(typedChange("👍", "👍🏽")).toEqual({ erase: 1, text: "👍🏽" });
    expect(typedChange("e\u0301", "e")).toEqual({ erase: 1, text: "" });
    expect(typedChange("a\nb", "a")).toEqual({ erase: 2, text: "" });
  });

  it("splits a long paste into parts the desktop takes, without cutting a character", () => {
    const text = `${"a".repeat(4_095)}😀${"b".repeat(5_000)}`;
    const parts = textParts(text);
    expect(parts.join("")).toBe(text);
    expect(parts.map((part) => part.length)).toEqual([4_095, 4_096, 906]);
    expect(textParts("")).toEqual([]);
  });
});

describe("addresses", () => {
  it("tells pages apart by their last slash, except the first page", () => {
    expect(sameAddress("http://localhost:3000", "http://localhost:3000/")).toBe(true);
    expect(sameAddress("http://0.0.0.0:3000/", "http://localhost:3000")).toBe(true);
    expect(sameAddress("https://example.com/docs", "https://example.com/docs/")).toBe(false);
  });

  it("reads what people type", () => {
    expect(addressUrl("5173")).toBe("http://localhost:5173");
    expect(addressUrl("localhost:3000/login")).toBe("http://localhost:3000/login");
    expect(addressUrl("192.168.1.4:8080")).toBe("http://192.168.1.4:8080");
    expect(addressUrl("example.com")).toBe("https://example.com");
    expect(addressUrl("http://example.com/a")).toBe("http://example.com/a");
    for (const text of ["", "  ", "hello", "two words"]) expect(addressUrl(text)).toBeUndefined();
  });

  it("shows the host", () => {
    expect(addressHost("http://localhost:5173/login?x=1")).toBe("localhost:5173");
    expect(addressHost("https://www.example.com/")).toBe("example.com");
    expect(addressHost("about:blank")).toBe("");
  });
});

describe("a page that did not load", () => {
  it("says what is wrong in words, and keeps an error it does not know", () => {
    const refused = "Could not load http://localhost:5173/: ERR_CONNECTION_REFUSED (-102)";
    expect(loadFailure("http://localhost:5173/", refused)).toBe(
      "Nothing is running at localhost:5173 on your desktop. Start its server, then try again.",
    );
    expect(loadFailure("https://example.com/", refused)).toBe("example.com refused the connection.");
    expect(loadFailure("https://exmple.con/", "ERR_NAME_NOT_RESOLVED")).toBe(
      "No site was found at exmple.con. Check the address.",
    );
    expect(loadFailure("https://example.com/", "ERR_CERT_DATE_INVALID")).toBe("ERR_CERT_DATE_INVALID");
  });
});
