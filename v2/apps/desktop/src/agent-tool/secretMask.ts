/** Shorter pieces of a secret, such as one line of a key file, would hide ordinary output. */
const MIN_PART = 8;

/**
 * Hides secrets in a command's output as it streams. Works on bytes (as latin1 text), so output that is not UTF-8
 * passes unchanged, and holds back only an ending that could be the start of a secret, so prompts show at once.
 */
export class SecretMask {
  private readonly needles: { text: string; label: string }[];
  private readonly starts: Set<string>;
  private held = "";

  constructor(secrets: Readonly<Record<string, string>>) {
    const found = new Map<string, string>();
    for (const [name, value] of Object.entries(secrets)) {
      const lines = value.split(/\r?\n/u);
      // A tool may print the line breaks of its own system.
      for (const whole of new Set([value, lines.join("\n"), lines.join("\r\n")])) {
        for (const form of forms(whole)) found.set(Buffer.from(form, "utf8").toString("latin1"), `[${name} hidden]`);
        // Some Windows tools print UTF-16.
        found.set(Buffer.from(whole, "utf16le").toString("latin1"), `[${name} hidden]`);
      }
    }
    this.needles = [...found]
      .map(([text, label]) => ({ text, label }))
      .sort((left, right) => right.text.length - left.text.length);
    this.starts = new Set(this.needles.map(({ text }) => text.charAt(0)));
  }

  push(chunk: Buffer): Buffer {
    return this.mask(this.held + chunk.toString("latin1"), false);
  }

  /** What was held back, once the output has ended. */
  end(): Buffer {
    return this.mask(this.held, true);
  }

  private mask(text: string, ended: boolean): Buffer {
    let output = "";
    let kept = 0;
    let at = 0;
    this.held = "";
    while (at < text.length) {
      if (!this.starts.has(text.charAt(at))) {
        at += 1;
        continue;
      }
      const left = text.length - at;
      if (
        !ended &&
        this.needles.some((needle) => needle.text.length > left && needle.text.startsWith(text.slice(at)))
      ) {
        this.held = text.slice(at);
        break;
      }
      const hit = this.needles.find((needle) => text.startsWith(needle.text, at));
      if (!hit) {
        at += 1;
        continue;
      }
      output += text.slice(kept, at) + hit.label;
      at += hit.text.length;
      kept = at;
    }
    return Buffer.from(output + text.slice(kept, at), "latin1");
  }
}

/**
 * What a value always looks like inside a longer base64 text, such as the "name:password" of a login header: one form
 * for each place it can start in a group of three bytes, without the end characters its neighbours change.
 */
function insideBase64(value: string): string[] {
  const bytes = Buffer.from(value, "utf8");
  return [0, 1, 2].map((offset) =>
    Buffer.concat([Buffer.alloc(offset), bytes])
      .toString("base64")
      .slice(Math.ceil((offset * 8) / 6), Math.floor(((offset + bytes.length) * 8) / 6)),
  );
}

/** The ways tools commonly print a value: as is, line by line, in JSON, in a URL, in hex, and in base64. */
function forms(value: string): string[] {
  const whole = [
    value,
    JSON.stringify(value).slice(1, -1),
    encodeURIComponent(value),
    encodeURIComponent(value).replace(/%[0-9A-F]{2}/gu, (code) => code.toLowerCase()),
    Buffer.from(value, "utf8").toString("hex"),
    Buffer.from(value, "utf8").toString("base64"),
    Buffer.from(value, "utf8").toString("base64url"),
    Buffer.from(value, "utf8").toString("hex").toUpperCase(),
  ];
  const parts = [
    ...value.split(/\r?\n/u),
    ...insideBase64(value).flatMap((form) => [form, form.replaceAll("+", "-").replaceAll("/", "_")]),
  ];
  return [...whole, ...parts.filter((part) => part.length >= MIN_PART)];
}
