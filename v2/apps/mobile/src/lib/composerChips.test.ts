import { splitAttachedContext, splitAttachedFiles } from "@zli-v2/client-runtime";
import { describe, expect, it } from "vitest";

import { attachmentUploads } from "./attachments.js";
import { addChip, chipLabel, composeMessage, type DraftChip, hasMessage, saidText } from "./composerChips.js";

const photo = { id: "1", uri: "file:///1.jpg", name: "1.jpg", dataBase64: "AA==" };
const document = { id: "2", uri: "file:///spec.pdf", name: "spec.pdf", dataBase64: "", path: "/data/1/spec.pdf" };
const context = (label: string, load: () => Promise<string>): DraftChip => ({
  kind: "context",
  choice: { key: label, kind: "chat", label, load },
});
const none = { photos: [], provider: "claude-code", knownSkills: new Set<string>() };

describe("what a message carries", () => {
  it("puts files, skills, quotes and documents after the words, where the chat reads them back", async () => {
    const quote: DraftChip = {
      kind: "quote",
      quote: { id: "q", text: "Two requests.", messageId: "m1", role: "assistant" },
    };
    const sent = await composeMessage({
      ...none,
      text: "Fix this",
      chips: [{ kind: "file", path: "src/app.ts" }, { kind: "skill", name: "review" }, quote],
      photos: [document],
    });
    if (!sent.ok) throw new Error(sent.error);
    const files = splitAttachedFiles(sent.text);
    expect(files.paths).toEqual(["/data/1/spec.pdf"]);
    const parts = splitAttachedContext(files.text);
    expect(parts.body.trim()).toBe("Fix this");
    expect(parts.files).toEqual(["src/app.ts"]);
    expect(parts.skills).toEqual(["review"]);
    expect(parts.attachments.map((entry) => entry.kind)).toEqual(["quote"]);
  });

  it("does not go out without something it could not read", async () => {
    const chips = [context("Login chat", () => Promise.reject(new Error("The desktop did not answer.")))];
    expect(await composeMessage({ ...none, text: "Read it", chips })).toEqual({
      ok: false,
      error: "Login chat could not be read. The desktop did not answer.",
    });
  });

  it("names what is there when nothing is typed", () => {
    expect(saidText("", [photo])).toBe("Look at these photos.");
    expect(saidText("", [document])).toBe("Look at these files.");
    expect(saidText(" Hi ", [photo])).toBe("Hi");
    expect(hasMessage("", [], [])).toBe(false);
    expect(hasMessage("", [], [{ kind: "file", path: "a" }])).toBe(true);
    const person: DraftChip = { kind: "person", to: { kind: "buddy", buddyId: "b", name: "Rex", detail: "" } };
    expect(hasMessage("", [], [person])).toBe(false);
    expect(chipLabel(person)).toBe("@Rex");
  });

  it("uploads photos and leaves documents to their path", () => {
    expect(attachmentUploads([photo, document]).map((file) => file.name)).toEqual(["1.jpg"]);
  });

  it("keeps one chip of each thing", () => {
    const chip: DraftChip = { kind: "file", path: "a.ts" };
    expect(addChip(addChip([], chip), { ...chip })).toHaveLength(1);
  });
});
