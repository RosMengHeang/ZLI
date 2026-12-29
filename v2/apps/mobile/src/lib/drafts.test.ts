import { beforeEach, describe, expect, it } from "vitest";

import { chipKey, type DraftChip } from "./composerChips.js";
import {
  addToDraft,
  changeChips,
  changePhotoDraft,
  endEdit,
  leaveFailure,
  readDraft,
  returnDraft,
  setDraft,
  startEdit,
  takeDraft,
  takeFailure,
} from "./drafts.js";

const key = "chat";
const file: DraftChip = { kind: "file", path: "src/app.ts" };
const photo = { id: "1", uri: "file:///1.jpg", name: "1.jpg", dataBase64: "AA==" };

describe("a message on its way out", () => {
  beforeEach(() => {
    takeDraft(key);
    setDraft(key, "");
  });

  it("empties the box at once, so what is typed meanwhile stays", () => {
    setDraft(key, "Fix the login form");
    changePhotoDraft(key, () => [photo]);
    changeChips(key, () => [file]);
    const taken = takeDraft(key);
    expect(taken).toMatchObject({ text: "Fix the login form", photos: [photo], chips: [file] });
    setDraft(key, "And the sign-up form");
    // The message arrived: nothing touches the box again.
    expect(readDraft(key)).toBe("And the sign-up form");
    expect(takeDraft(key)).toMatchObject({ photos: [], chips: [] });
  });

  it("goes back ahead of what was typed since when it did not arrive", () => {
    setDraft(key, "First");
    changeChips(key, () => [file]);
    const taken = takeDraft(key);
    setDraft(key, "Second");
    changePhotoDraft(key, () => [photo]);
    returnDraft(key, taken);
    const back = takeDraft(key);
    expect(back.text).toBe("First\n\nSecond");
    expect(back.chips.map(chipKey)).toEqual(["file:src/app.ts"]);
    expect(back.photos).toEqual([photo]);
  });

  it("goes back as it was when nothing was typed since", () => {
    setDraft(key, "First ");
    returnDraft(key, takeDraft(key));
    expect(readDraft(key)).toBe("First ");
  });

  it("puts back what was typed before an edit, when the edit ends or goes out", () => {
    setDraft(key, "half a thought");
    startEdit(key, { messageId: "m1", text: "Old words" });
    expect(readDraft(key)).toBe("Old words");
    startEdit(key, { messageId: "m2", text: "Older words" });
    endEdit(key);
    expect(readDraft(key)).toBe("half a thought");

    startEdit(key, { messageId: "m1", text: "Old words" });
    setDraft(key, "New words");
    const taken = takeDraft(key);
    expect(taken).toMatchObject({ text: "New words", edit: { messageId: "m1", text: "Old words" } });
    expect(readDraft(key)).toBe("half a thought");
    returnDraft(key, taken);
    expect(readDraft(key)).toBe("New words");
    endEdit(key);
    expect(readDraft(key)).toBe("half a thought");
  });

  it("carries the reason a new chat's first message failed to the chat, once", () => {
    setDraft("start:", "Build it");
    returnDraft("new-thread", takeDraft("start:"));
    leaveFailure("new-thread", "Your message was not sent.");
    expect(readDraft("start:")).toBe("");
    expect(readDraft("new-thread")).toBe("Build it");
    expect(takeFailure("new-thread")).toBe("Your message was not sent.");
    expect(takeFailure("new-thread")).toBeUndefined();
    addToDraft("new-thread", "");
  });
});
