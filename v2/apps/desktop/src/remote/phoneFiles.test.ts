import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { describe, expect, it } from "vitest";

import { safeFileName, savePhoneFile } from "./phoneFiles.js";

describe("a document from the phone", () => {
  it("keeps its name and never leaves its folder", () => {
    expect(safeFileName("Plan v2.pdf")).toBe("Plan v2.pdf");
    expect(safeFileName("../../etc/passwd")).toBe("passwd");
    expect(safeFileName("C:\\Windows\\system.ini")).toBe("system.ini");
    expect(safeFileName("..")).toBe("file");
    expect(safeFileName("a`b?.md")).toBe("a-b-.md");
    expect(safeFileName("con.txt")).toBe("_con.txt");
    expect(safeFileName(`${"x".repeat(300)}.pdf`)).toMatch(/^x{116}\.pdf$/u);
  });

  it("saves two files with one name apart", async () => {
    const root = await mkdtemp(join(tmpdir(), "zli-phone-files-"));
    try {
      const first = await savePhoneFile(root, "notes.md", Buffer.from("one"));
      const second = await savePhoneFile(root, "../notes.md", Buffer.from("two"));
      expect(first).not.toBe(second);
      expect(relative(root, dirname(second))).not.toContain("..");
      expect(await readFile(first, "utf8")).toBe("one");
      expect(await readFile(second, "utf8")).toBe("two");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
