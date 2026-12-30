import { describe, expect, it } from "vitest";

import {
  concatBytes,
  counterBytes,
  equalBytes,
  fromBase64Url,
  nativeBytes,
  portableBytes,
  readCounter,
  toBase64Url,
  utf8Decode,
  utf8Encode,
} from "./bytes.js";

describe("bytes", () => {
  it("round-trips base64url for every length and matches the standard alphabet", () => {
    for (let length = 0; length < 40; length += 1) {
      const bytes = Uint8Array.from({ length }, (_, index) => (index * 37 + length) & 0xff);
      const encoded = toBase64Url(bytes);
      const standard = btoa(String.fromCharCode(...bytes));
      expect(encoded).toBe(standard.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, ""));
      expect(fromBase64Url(encoded)).toEqual(bytes);
    }
  });

  it("rejects malformed base64url", () => {
    expect(() => fromBase64Url("a")).toThrow();
    expect(() => fromBase64Url("ab+c")).toThrow();
    expect(() => fromBase64Url("ab=")).toThrow();
    // "AB" would carry non-zero padding bits; only "AA" encodes a single zero byte.
    expect(() => fromBase64Url("AB")).toThrow();
  });

  it("encodes and decodes UTF-8 like TextEncoder and TextDecoder", () => {
    const samples = ["", "plain", "naïve café", "日本語", "emoji 🚀 and 👩‍💻", "\u0000\u007f\u0080\u07ff\u0800\uffff"];
    for (const sample of samples) {
      const encoded = utf8Encode(sample);
      expect(encoded).toEqual(new TextEncoder().encode(sample));
      expect(utf8Decode(encoded)).toBe(sample);
    }
  });

  it("replaces malformed UTF-8 the way TextDecoder does", () => {
    const malformed = [
      Uint8Array.of(0xff),
      Uint8Array.of(0xc0, 0x80),
      Uint8Array.of(0xe2, 0x82),
      Uint8Array.of(0xed, 0xa0, 0x80),
      Uint8Array.of(0x61, 0xf0, 0x9f, 0x98),
    ];
    for (const bytes of malformed) expect(utf8Decode(bytes)).toBe(new TextDecoder().decode(bytes));
  });

  it("decodes runs of ASCII next to other scripts, at every length around a run and a chunk", () => {
    for (const length of [0, 1, 15, 16, 17, 8_191, 8_192, 8_193, 20_000]) {
      const ascii = "a".repeat(length);
      for (const text of [ascii, `ខ្មែរ${ascii}😀`, `${ascii}é${ascii}`, `\ufeff${ascii}`])
        expect(portableBytes.utf8Decode(new TextEncoder().encode(text))).toBe(text);
    }
    const cut = Uint8Array.of(...new TextEncoder().encode("a".repeat(20)), 0xe1, 0x9e, 0x61);
    expect(portableBytes.utf8Decode(cut)).toBe(new TextDecoder().decode(cut));
  });

  it("decodes long text without overflowing the call stack", () => {
    const text = "x".repeat(200_000);
    expect(utf8Decode(utf8Encode(text))).toBe(text);
  });

  it("writes and reads 8-byte counters", () => {
    for (const value of [0, 1, 255, 2 ** 32 - 1, 2 ** 32, Number.MAX_SAFE_INTEGER]) {
      expect(readCounter(counterBytes(value))).toBe(value);
    }
    expect(() => counterBytes(-1)).toThrow();
    expect(() => counterBytes(1.5)).toThrow();
  });

  it("concatenates and compares bytes", () => {
    const joined = concatBytes(Uint8Array.of(1, 2), Uint8Array.of(), Uint8Array.of(3));
    expect(joined).toEqual(Uint8Array.of(1, 2, 3));
    expect(equalBytes(joined, Uint8Array.of(1, 2, 3))).toBe(true);
    expect(equalBytes(joined, Uint8Array.of(1, 2, 4))).toBe(false);
    expect(equalBytes(joined, Uint8Array.of(1, 2))).toBe(false);
  });
});

describe("Node's codec against the loops", () => {
  const native = nativeBytes();
  if (!native) throw new Error("Node should have a native codec.");
  // A fixed sequence, so a failure happens again on the next run.
  let state = 0x2f6e2b1;
  const below = (limit: number) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((state / 2 ** 32) * limit);
  };
  const pick = <T>(values: readonly T[]) => values[below(values.length)] as T;
  const outcome = (decode: (text: string) => Uint8Array, text: string) => {
    try {
      return decode(text).join();
    } catch (error) {
      return String(error);
    }
  };
  const LENGTHS = [...Array.from({ length: 301 }, (_, length) => length), 4_095, 4_096, 4_097, 8_193, 200_003];

  it("reads and writes every length alike, also from the middle of a larger buffer", () => {
    for (const length of LENGTHS) {
      const bytes = Uint8Array.from({ length: length + 9 }, () => below(256)).subarray(5, 5 + length);
      const encoded = native.toBase64Url(bytes);
      expect(encoded === portableBytes.toBase64Url(bytes)).toBe(true);
      expect(equalBytes(native.fromBase64Url(encoded), bytes)).toBe(true);
    }
  });

  it("refuses exactly the base64url the loops refuse", () => {
    const odd = ["+", "/", "=", " ", "\n", "\t", "\0", ".", "\u00e9", "\u0141", "\uff21", "\ud800", "\u{1f680}"];
    for (const length of LENGTHS) {
      const text = portableBytes.toBase64Url(Uint8Array.from({ length }, () => below(256)));
      const at = below(text.length + 1);
      const changed = [
        ...odd.flatMap((character) => [text + character, character + text]),
        text.slice(0, at) + pick(odd) + text.slice(at),
        text.slice(0, at) + pick(odd) + text.slice(at + 1),
        text.slice(0, at),
        `${text}==`,
        `${text}A`,
        ...[..."ABCDEFGHQgw048-_"].map((last) => text.slice(0, -1) + last),
      ];
      for (const input of changed) {
        const expected = outcome(portableBytes.fromBase64Url, input);
        if (outcome(native.fromBase64Url, input) !== expected) expect.fail(`Differs for ${JSON.stringify(input)}`);
      }
    }
    for (const input of ["AB", "AAB", "A", "AA==", "AA\n", "A A", "ab+c", "ab/c"])
      expect(() => native.fromBase64Url(input)).toThrow("Invalid base64url text.");
  });

  it("replaces malformed UTF-8 and lone surrogates alike, and keeps a byte order mark", () => {
    const edges = [
      0x00, 0x41, 0x7f, 0x80, 0x8f, 0x90, 0x9f, 0xa0, 0xbb, 0xbf, 0xc0, 0xc2, 0xdf, 0xe0, 0xed, 0xef,
    ].concat([0xf0, 0xf4, 0xf5, 0xff]);
    const units = [0x41, 0x7f, 0x80, 0x7ff, 0x800, 0xd7ff, 0xd800, 0xdbff, 0xdc00, 0xdfff, 0xe000, 0xfeff, 0xffff];
    const decodesAlike = (bytes: Uint8Array) => {
      if (native.utf8Decode(bytes) !== portableBytes.utf8Decode(bytes)) expect.fail(`Differs for ${bytes}`);
    };
    for (const a of edges)
      for (const b of edges) for (const c of edges) for (const d of edges) decodesAlike(Uint8Array.of(a, b, c, d));
    for (const length of LENGTHS) {
      decodesAlike(Uint8Array.from({ length }, () => pick(edges)));
      const text = Array.from({ length }, () => String.fromCharCode(pick(units))).join("");
      expect(equalBytes(native.utf8Encode(text), portableBytes.utf8Encode(text))).toBe(true);
    }
    expect(native.utf8Decode(Uint8Array.of(0xef, 0xbb, 0xbf, 0x61))).toBe("\ufeffa");
  });

  it("returns plain arrays that share no memory", () => {
    for (const output of [native.fromBase64Url("AQID"), native.utf8Encode("abc")]) {
      expect(output.constructor).toBe(Uint8Array);
      expect(output.buffer.byteLength).toBe(3);
    }
  });

  it("falls back to the loops without Buffer, or with a stand-in that differs", () => {
    expect(nativeBytes({})).toBeUndefined();
    const { Buffer: NodeBuffer } = globalThis as unknown as Required<NonNullable<Parameters<typeof nativeBytes>[0]>>;
    const standIn = (change: (text: string, encoding: string) => string) => ({
      TextEncoder,
      Buffer: {
        from: (buffer: ArrayBufferLike, offset: number, length: number) => {
          const real = NodeBuffer.from(buffer, offset, length);
          return {
            toString: (encoding: string) => change(real.toString(encoding), encoding),
            write: (text: string, encoding: string) => real.write(text, encoding),
          };
        },
      },
    });
    expect(nativeBytes(standIn((text) => text))).toBeDefined();
    expect(nativeBytes(standIn((text) => text.replace("\ufeff", "")))).toBeUndefined();
    expect(nativeBytes(standIn((text, encoding) => (encoding === "utf8" ? text : `${text}=`)))).toBeUndefined();
    expect(
      nativeBytes(
        standIn(() => {
          throw new TypeError("Unknown encoding: base64url");
        }),
      ),
    ).toBeUndefined();
  });
});
