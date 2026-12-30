import { describe, expect, it } from "vitest";

import { parseZliArgs, runZli } from "./cli.js";
import { SecretMask } from "./secretMask.js";

const SECRET = 'sk_live_a+b/c"d$e';

function masked(secrets: Record<string, string>, chunks: (string | Buffer)[]): string {
  const mask = new SecretMask(secrets);
  return Buffer.concat([...chunks.map((chunk) => mask.push(Buffer.from(chunk))), mask.end()]).toString("utf8");
}

describe("SecretMask", () => {
  it("hides a value however the output is split, and leaves the rest alone", () => {
    const text = `key é=${SECRET}; again ${SECRET}\nsk_live_other`;
    for (let size = 1; size <= 9; size += 1) {
      const bytes = Buffer.from(text);
      const chunks = Array.from({ length: Math.ceil(bytes.length / size) }, (_, index) =>
        bytes.subarray(index * size, (index + 1) * size),
      );
      expect(masked({ KEY: SECRET }, chunks), `chunks of ${size}`).toBe(
        "key é=[KEY hidden]; again [KEY hidden]\nsk_live_other",
      );
    }
  });

  it("hides the JSON, URL and base64 forms, and each line of a key file", () => {
    const base64 = Buffer.from(SECRET).toString("base64");
    expect(masked({ KEY: SECRET }, [JSON.stringify({ a: SECRET }), encodeURIComponent(SECRET), base64])).toBe(
      '{"a":"[KEY hidden]"}[KEY hidden][KEY hidden]',
    );
    const hex = Buffer.from(SECRET).toString("hex");
    expect(masked({ KEY: SECRET }, [hex, " ", Buffer.from(SECRET, "utf16le")])).toBe("[KEY hidden] [KEY hidden]");
    expect(masked({ PEM: "BEGIN KEY\nabcdefghij\nEND" }, ["x abcdefghij\r\nEND"])).toBe("x [PEM hidden]\r\nEND");
  });

  it("hides a value inside a longer base64 text, such as the login curl -v prints", () => {
    for (const [before, after] of [
      ["", ":"],
      ["u:", ""],
      ["me:", ""],
      ["bob:", "\n"],
    ] as const) {
      const basic = Buffer.from(`${before}${SECRET}${after}`).toString("base64");
      const shown = masked({ KEY: SECRET }, [`Authorization: Basic ${basic}\n`]);
      expect(shown, basic).toContain("[KEY hidden]");
      expect(shown.replace(/^Authorization: Basic |\[KEY hidden\]|\s/gu, "").length, shown).toBeLessThanOrEqual(
        Math.ceil(((before + after).length * 4) / 3) + 4,
      );
    }
    expect(masked({ KEY: SECRET }, [Buffer.from(SECRET).toString("hex").toUpperCase()])).toBe("[KEY hidden]");
  });

  it("hides short values in every form, and line breaks of another system", () => {
    expect(
      masked({ KEY: "a1!" }, [`${Buffer.from("a1!").toString("hex")} ${Buffer.from("a1!").toString("base64")}`]),
    ).toBe("[KEY hidden] [KEY hidden]");
    expect(masked({ KEY: "abc123\ndef456" }, ["x abc123\r\ndef456 y"])).toBe("x [KEY hidden] y");
    expect(masked({ KEY: "abc123\r\ndef456" }, ["x abc123\ndef456 y"])).toBe("x [KEY hidden] y");
  });

  it("shows a prompt at once, holding back only what could start a secret", () => {
    const mask = new SecretMask({ KEY: SECRET });
    expect(mask.push(Buffer.from("Continue? ")).toString()).toBe("Continue? ");
    expect(mask.push(Buffer.from("ok sk_l")).toString()).toBe("ok ");
    expect(mask.end().toString()).toBe("sk_l");
  });
});

describe("zli secret", () => {
  it("reads codes before -- and leaves the command's own options alone", () => {
    expect(parseZliArgs(["secret", "run", "A", "B", "--", "npm", "test", "--", "--watch"])).toEqual({
      kind: "secretrun",
      refs: ["A", "B"],
      command: ["npm", "test", "--", "--watch"],
    });
    expect(parseZliArgs(["secret", "write", "A"])).toEqual({
      kind: "call",
      action: "secretwrite",
      input: { ref: "A" },
    });
    for (const args of [["run", "A"], ["run", "--", "env"], ["read", "A"], []])
      expect(() => parseZliArgs(["secret", ...args])).toThrow("ZLI never prints a secret");
  });

  it("gives the command the secret, hides it in both outputs, and passes on the exit code", async () => {
    const printed = { stdout: "", stderr: "" };
    const code = await runZli(
      {
        kind: "secretrun",
        refs: ["MY_KEY:x"],
        command: [
          process.execPath,
          "-e",
          "console.log(process.env.MY_KEY.length, process.env.MY_KEY); console.error(process.env.MY_KEY); process.exit(3)",
        ],
      },
      async (action, input) => {
        expect([action, input]).toEqual(["secretread", { refs: ["MY_KEY:x"] }]);
        return { values: { MY_KEY: SECRET } };
      },
      {
        stdout: (text) => {
          printed.stdout += text;
        },
        stderr: (text) => {
          printed.stderr += text;
        },
      },
    );
    expect(code).toBe(3);
    expect(printed).toEqual({ stdout: `${SECRET.length} [MY_KEY hidden]\n`, stderr: "[MY_KEY hidden]\n" });
  });

  it("runs npm, which is a .cmd file on Windows", async () => {
    const out: string[] = [];
    const io = { stdout: (text: string | Buffer) => out.push(String(text)), stderr: () => undefined };
    const command = { kind: "secretrun" as const, refs: ["A:x"], command: ["npm", "--version"] };
    expect(await runZli(command, async () => ({ values: { A: "unused-value" } }), io)).toBe(0);
    expect(out.join("").trim()).toMatch(/^\d+\.\d+/u);
  });
});
