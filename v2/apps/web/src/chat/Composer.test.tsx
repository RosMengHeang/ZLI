// @vitest-environment jsdom

import { act, type ComponentProps } from "react";
import { afterEach, describe, expect, it, type Mock, vi } from "vitest";

import { cleanupRuntimeRenders, renderWithRuntime, typeInto } from "../review/testRuntime.js";
import { skippedFilesMessage } from "./attachedFiles.js";
import { Composer } from "./Composer.js";
import { resetDraftsForTests } from "./drafts.js";
import { resetUnsentForTests } from "./unsent.js";

afterEach(async () => {
  await cleanupRuntimeRenders();
  vi.restoreAllMocks();
  resetUnsentForTests();
  resetDraftsForTests();
  localStorage.clear();
});

type Submit = (
  text: string,
  attachments: unknown[],
  options?: { flip?: boolean; messageId?: string },
) => Promise<boolean>;

async function renderComposer(
  onSubmit: Mock<Submit> = vi.fn<Submit>(async () => true),
  extra: Partial<ComponentProps<typeof Composer>> = {},
) {
  await renderWithRuntime(
    <Composer
      displayName="Droid"
      branch="main"
      disabled={false}
      models={undefined}
      model={undefined}
      modelLocked={false}
      onModelChange={() => undefined}
      permissionMode="full-access"
      projectId="00000000-0000-4000-8000-000000000010"
      onSubmit={onSubmit}
      {...extra}
    />,
    () => ({ result: {} }),
  );
  const textarea = document.querySelector("textarea") as HTMLTextAreaElement;
  return { onSubmit, textarea };
}

async function dropFiles(files: File[]) {
  const form = document.querySelector("form") as HTMLFormElement;
  const event = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: { types: ["Files"], files } });
  await act(async () => {
    form.dispatchEvent(event);
  });
}

describe("skippedFilesMessage", () => {
  it("names every skipped file, grouped by reason", () => {
    expect(skippedFilesMessage([])).toBeUndefined();
    expect(skippedFilesMessage([{ name: "a.exe", reason: "unsupported type" }])).toBe(
      "Skipped a.exe: unsupported type.",
    );
    expect(
      skippedFilesMessage([
        { name: "a.exe", reason: "unsupported type" },
        { name: "big.png", reason: "larger than 10 MB" },
        { name: "b.zip", reason: "unsupported type" },
      ]),
    ).toBe("Skipped a.exe and b.zip: unsupported type. Skipped big.png: larger than 10 MB.");
    const many = ["a", "b", "c", "d", "e"].map((name) => ({ name, reason: "unsupported type" }));
    expect(skippedFilesMessage(many)).toBe("Skipped a, b, c and 2 more: unsupported type.");
  });
});

describe("Composer", () => {
  it("keeps the good files from a mixed drop and names the skipped ones", async () => {
    await renderComposer();
    await dropFiles([
      new File(["x"], "a.exe", { type: "application/octet-stream" }),
      new File(["x"], "shot.png", { type: "image/png" }),
      new File(["x"], "b.zip", { type: "application/zip" }),
    ]);
    expect(document.body.textContent).toContain(
      "Skipped a.exe and b.zip: only PNG, JPEG, GIF and WebP images can be attached here.",
    );
    const attachments = document.querySelector('[aria-label="Attachments"]');
    expect(attachments?.querySelectorAll("li")).toHaveLength(1);
  });

  it("does not send on Enter while an input method is composing", async () => {
    const { onSubmit, textarea } = await renderComposer();
    await typeInto(textarea, "こんにちは");
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }));
    });
    expect(onSubmit).not.toHaveBeenCalled();

    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });
});

/** An onSubmit whose sends finish only when the test says so. */
function heldSubmit() {
  const finishers: ((sent: boolean) => void)[] = [];
  const onSubmit = vi.fn<Submit>(
    () =>
      new Promise<boolean>((resolve) => {
        finishers.push(resolve);
      }),
  );
  const finish = async (sent: boolean) => {
    await act(async () => {
      finishers.shift()?.(sent);
    });
  };
  return { onSubmit, finish };
}

async function pressEnter(textarea: HTMLTextAreaElement) {
  await act(async () => {
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
}

function attachmentCount() {
  return document.querySelector('[aria-label="Attachments"]')?.querySelectorAll("li").length ?? 0;
}

describe("Composer sends that fail or finish late", () => {
  it("keeps what was typed after a send that then fails, and holds the failed message apart", async () => {
    const { onSubmit, finish } = heldSubmit();
    const { textarea } = await renderComposer(onSubmit);
    await typeInto(textarea, "first message");
    await pressEnter(textarea);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(textarea.value).toBe("");

    await typeInto(textarea, "second message");
    await finish(false);
    expect(textarea.value).toBe("second message");
    const unsent = document.querySelector('[aria-label="Messages not sent"]');
    expect(unsent?.textContent).toContain("first message");

    // Retry sends the failed one as it was, under the same id, and leaves the draft alone.
    const firstId = onSubmit.mock.calls[0]?.[2]?.messageId;
    expect(firstId).toEqual(expect.any(String));
    const retry = document.querySelector('[aria-label="Retry: first message"]') as HTMLButtonElement;
    await act(async () => {
      retry.click();
    });
    expect(onSubmit).toHaveBeenCalledTimes(2);
    expect(onSubmit.mock.calls[1]?.[0]).toBe("first message");
    expect(onSubmit.mock.calls[1]?.[2]?.messageId).toBe(firstId);
    await finish(true);
    expect(document.querySelector('[aria-label="Messages not sent"]')).toBeNull();
    expect(textarea.value).toBe("second message");
  });

  it("puts a failed message back with Edit ahead of newer text, and drops it with Discard", async () => {
    const { onSubmit, finish } = heldSubmit();
    const { textarea } = await renderComposer(onSubmit);
    await typeInto(textarea, "one");
    await pressEnter(textarea);
    await typeInto(textarea, "two");
    await finish(false);
    await act(async () => {
      (document.querySelector('[aria-label="Edit: one"]') as HTMLButtonElement).click();
    });
    expect(textarea.value).toBe("one\n\ntwo");
    expect(document.querySelector('[aria-label="Messages not sent"]')).toBeNull();

    await pressEnter(textarea);
    await typeInto(textarea, "three");
    await finish(false);
    await act(async () => {
      (document.querySelector('[aria-label^="Discard: one"]') as HTMLButtonElement).click();
    });
    expect(document.querySelector('[aria-label="Messages not sent"]')).toBeNull();
    expect(textarea.value).toBe("three");
  });

  it("puts a failed message back in an untouched box, and sending it again keeps its id", async () => {
    const { onSubmit, finish } = heldSubmit();
    const { textarea } = await renderComposer(onSubmit);
    await typeInto(textarea, "hello");
    await pressEnter(textarea);
    await finish(false);
    expect(textarea.value).toBe("hello");
    expect(document.querySelector('[aria-label="Messages not sent"]')).toBeNull();

    await pressEnter(textarea);
    expect(onSubmit).toHaveBeenCalledTimes(2);
    expect(onSubmit.mock.calls[1]?.[2]?.messageId).toBe(onSubmit.mock.calls[0]?.[2]?.messageId);
    await finish(true);

    await typeInto(textarea, "hello");
    await pressEnter(textarea);
    expect(onSubmit.mock.calls[2]?.[2]?.messageId).not.toBe(onSubmit.mock.calls[0]?.[2]?.messageId);
    await finish(true);
  });

  it("clears only the attachments that went out when a send succeeds", async () => {
    const { onSubmit, finish } = heldSubmit();
    const { textarea } = await renderComposer(onSubmit);
    await dropFiles([new File(["a"], "sent.png", { type: "image/png" })]);
    await typeInto(textarea, "look at this");
    await pressEnter(textarea);
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]?.[1]).toHaveLength(1);
    expect(attachmentCount()).toBe(0);

    await dropFiles([new File(["b"], "next.png", { type: "image/png" })]);
    await finish(true);
    expect(attachmentCount()).toBe(1);
    const left = document.querySelector('[aria-label="Attachments"]')?.innerHTML ?? "";
    expect(left).toContain("next.png");
    expect(left).not.toContain("sent.png");
  });
});

/** Holds every image read until the test finishes it, so a send can be caught while it is still being prepared. */
function heldReads() {
  const readers: FileReader[] = [];
  vi.spyOn(FileReader.prototype, "readAsDataURL").mockImplementation(function (this: FileReader) {
    readers.push(this);
  });
  return {
    succeed: async () => {
      await act(async () => {
        for (const reader of readers.splice(0)) {
          Object.defineProperty(reader, "result", { value: "data:image/png;base64,QQ==" });
          reader.onload?.(new ProgressEvent("load") as ProgressEvent<FileReader>);
        }
      });
    },
    fail: async () => {
      await act(async () => {
        for (const reader of readers.splice(0))
          reader.onerror?.(new ProgressEvent("error") as ProgressEvent<FileReader>);
      });
    },
  };
}

describe("Composer edits made while a send is being prepared", () => {
  it("keeps text and attachments added while the message was still being read", async () => {
    const reads = heldReads();
    const { onSubmit, finish } = heldSubmit();
    const { textarea } = await renderComposer(onSubmit);
    await dropFiles([new File(["a"], "sent.png", { type: "image/png" })]);
    await typeInto(textarea, "look");
    await pressEnter(textarea);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(textarea.value).toBe("");

    await typeInto(textarea, "next");
    await dropFiles([new File(["b"], "next.png", { type: "image/png" })]);
    await reads.succeed();
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0]?.[0]).toBe("look");
    await finish(true);
    expect(textarea.value).toBe("next");
    const left = document.querySelector('[aria-label="Attachments"]')?.innerHTML ?? "";
    expect(left).toContain("next.png");
    expect(left).not.toContain("sent.png");
  });

  it("puts a message that could not be prepared back ahead of what was typed and attached since", async () => {
    const reads = heldReads();
    const { onSubmit } = heldSubmit();
    const { textarea } = await renderComposer(onSubmit);
    await dropFiles([new File(["a"], "sent.png", { type: "image/png" })]);
    await typeInto(textarea, "look");
    await pressEnter(textarea);
    await typeInto(textarea, "next");
    await dropFiles([new File(["b"], "next.png", { type: "image/png" })]);
    await reads.fail();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(textarea.value).toBe("look\n\nnext");
    const left = document.querySelector('[aria-label="Attachments"]')?.innerHTML ?? "";
    expect(left.indexOf("sent.png")).toBeGreaterThanOrEqual(0);
    expect(left.indexOf("sent.png")).toBeLessThan(left.indexOf("next.png"));
    expect(document.querySelector('[aria-label="Messages not sent"]')).toBeNull();
  });
});

describe("Composer messages that outlive their box", () => {
  it("keeps a send that fails after its box closed, and a new box retries it under the same id", async () => {
    const { onSubmit, finish } = heldSubmit();
    const first = await renderComposerKeyed(onSubmit, "chat-1");
    await typeInto(first.textarea, "hello");
    await pressEnter(first.textarea);
    const id = onSubmit.mock.calls[0]?.[2]?.messageId;
    await cleanupRuntimeRenders();
    await finish(false);

    const second = await renderComposerKeyed(onSubmit, "chat-1");
    expect(second.textarea.value).toBe("");
    await act(async () => {
      (document.querySelector('[aria-label="Retry: hello"]') as HTMLButtonElement).click();
    });
    expect(onSubmit.mock.calls[1]?.[2]?.messageId).toBe(id);
    await finish(true);
    expect(document.querySelector('[aria-label="Messages not sent"]')).toBeNull();
  });

  it("shows a message a restart cut off as possibly sent, and retries it under the same id", async () => {
    const { onSubmit } = heldSubmit();
    const first = await renderComposerKeyed(onSubmit, "chat-2");
    await typeInto(first.textarea, "deploy it");
    await pressEnter(first.textarea);
    const id = onSubmit.mock.calls[0]?.[2]?.messageId;
    await cleanupRuntimeRenders();
    // The app closes with the send unanswered.
    resetUnsentForTests();

    const retried = vi.fn<Submit>(async () => true);
    await renderComposerKeyed(retried, "chat-2");
    const row = document.querySelector('[aria-label="Messages not sent"]');
    expect(row?.textContent).toContain("May have gone out");
    await act(async () => {
      (document.querySelector('[aria-label="Retry: deploy it"]') as HTMLButtonElement).click();
    });
    expect(retried.mock.calls[0]?.[2]?.messageId).toBe(id);
  });

  it("keeps a failed message's id across a restart while it waits, unchanged, back in the box", async () => {
    const { onSubmit, finish } = heldSubmit();
    const first = await renderComposerKeyed(onSubmit, "chat-3");
    await typeInto(first.textarea, "ship");
    await pressEnter(first.textarea);
    await finish(false);
    expect(first.textarea.value).toBe("ship");
    await cleanupRuntimeRenders();
    resetUnsentForTests();
    resetDraftsForTests();

    const second = await renderComposerKeyed(onSubmit, "chat-3");
    expect(second.textarea.value).toBe("ship");
    await pressEnter(second.textarea);
    expect(onSubmit.mock.calls[1]?.[2]?.messageId).toBe(onSubmit.mock.calls[0]?.[2]?.messageId);
    await finish(true);
  });

  it("keeps the original delivery when reattaching a lost image after restart", async () => {
    const { onSubmit, finish } = heldSubmit();
    const first = await renderComposerKeyed(onSubmit, "image-retry");
    const image = () => new File(["a"], "chart.png", { type: "image/png" });
    await typeInto(first.textarea, "review");
    await dropFiles([image()]);
    await pressEnter(first.textarea);
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    await finish(false);
    await cleanupRuntimeRenders();
    resetUnsentForTests();
    resetDraftsForTests();

    const second = await renderComposerKeyed(onSubmit, "image-retry");
    await dropFiles([image()]);
    await pressEnter(second.textarea);
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2));
    expect(onSubmit.mock.calls[1]?.[2]?.messageId).toBe(onSubmit.mock.calls[0]?.[2]?.messageId);
    await finish(true);
  });

  it("sends the same text with other attachments as a new message", async () => {
    const { onSubmit, finish } = heldSubmit();
    const { textarea } = await renderComposer(onSubmit);
    await typeInto(textarea, "see file");
    await pressEnter(textarea);
    await finish(false);
    await dropFiles([new File(["a"], "added.png", { type: "image/png" })]);
    await pressEnter(textarea);
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2));
    expect(onSubmit.mock.calls[1]?.[2]?.messageId).not.toBe(onSubmit.mock.calls[0]?.[2]?.messageId);
    await finish(true);
  });
});

async function renderComposerKeyed(onSubmit: Mock<Submit>, draftKey: string) {
  await renderWithRuntime(
    <Composer
      displayName="Droid"
      branch="main"
      disabled={false}
      models={undefined}
      model={undefined}
      modelLocked={false}
      onModelChange={() => undefined}
      permissionMode="full-access"
      projectId="00000000-0000-4000-8000-000000000010"
      draftKey={draftKey}
      onSubmit={onSubmit}
    />,
    () => ({ result: {} }),
  );
  const textarea = document.querySelector("textarea") as HTMLTextAreaElement;
  return { onSubmit, textarea };
}

describe("Composer suggestion", () => {
  let offers = 0;
  const render = async (extra: Partial<ComponentProps<typeof Composer>> = {}) => {
    offers += 1;
    const suggestion = { id: `offer-${offers}`, text: "run the tests" };
    return { suggestion, ...(await renderComposer(undefined, { suggestion, ...extra })) };
  };
  const press = async (textarea: HTMLTextAreaElement, init: KeyboardEventInit) => {
    const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
    await act(async () => {
      textarea.dispatchEvent(event);
    });
    return event;
  };
  const hint = () => document.querySelector<HTMLButtonElement>(".composer-suggestion-take");

  it.each(["Tab", "ArrowRight"])("fills the box on %s without sending", async (key) => {
    const { textarea, onSubmit } = await render();
    expect(textarea.placeholder).toBe("run the tests");
    expect((await press(textarea, { key })).defaultPrevented).toBe(true);
    expect(textarea.value).toBe("run the tests");
    expect(hint()).toBeNull();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("fills the box when the hint is clicked", async () => {
    const { textarea, onSubmit } = await render();
    await act(async () => hint()?.click());
    expect(textarea.value).toBe("run the tests");
    expect(document.activeElement).toBe(textarea);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("stays away after Escape, also when the box is opened again", async () => {
    const { textarea, suggestion } = await render();
    await press(textarea, { key: "Escape" });
    expect(textarea.placeholder).toContain("Ask Droid");
    await cleanupRuntimeRenders();
    const again = await renderComposer(undefined, { suggestion });
    expect(again.textarea.placeholder).toContain("Ask Droid");
  });

  it("leaves Tab alone with a modifier, during composition, and once something is typed", async () => {
    const { textarea } = await render();
    expect((await press(textarea, { key: "Tab", shiftKey: true })).defaultPrevented).toBe(false);
    expect((await press(textarea, { key: "Tab", isComposing: true })).defaultPrevented).toBe(false);
    await typeInto(textarea, "my own words");
    expect(hint()).toBeNull();
    expect((await press(textarea, { key: "Tab" })).defaultPrevented).toBe(false);
    expect(textarea.value).toBe("my own words");
  });

  it("gives way to an attached file", async () => {
    await render();
    await dropFiles([new File(["x"], "shot.png", { type: "image/png" })]);
    expect(hint()).toBeNull();
  });
});
