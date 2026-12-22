// @vitest-environment jsdom

import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { FileLinks } from "../files/FileIndex.js";
import { findFileReferences, indexBasenames, parseFileReference } from "../files/filePaths.js";
import { cleanupRuntimeRenders, renderWithRuntime } from "../review/testRuntime.js";
import { ChatImageScope } from "./ChatImage.js";
import { ComposerLinks, linkedText, webLinks } from "./LinkedText.js";
import { Markdown } from "./Markdown.js";

const VIDEO = "final/1 Cloud Computing - all 27 questions.mp4";

afterEach(async () => {
  vi.useRealTimers();
  await cleanupRuntimeRenders();
});

function links(): FileLinks {
  const files = new Set([VIDEO, "final/time stamps.txt"]);
  const basenames = indexBasenames(files);
  return {
    find: (text) => findFileReferences(text, "C:/repo", files, basenames),
    resolve: (text) => parseFileReference(text, "C:/repo", files, basenames),
    open: vi.fn(),
    touch: () => undefined,
  };
}

const reply = (text: string, fileLinks = links()) =>
  renderWithRuntime(
    <ChatImageScope value="w1">
      <Markdown text={text} links={fileLinks} showMedia />
    </ChatImageScope>,
  );
const played = () =>
  [...document.querySelectorAll("video")].map((video) => new URL(video.src).searchParams.get("path"));

describe("videos in replies", () => {
  it("opens links whose path has spaces, and plays the linked video once", async () => {
    const fileLinks = links();
    await reply(
      `[the video](<${VIDEO}>) and [again](${encodeURI(VIDEO)}), [times](<final/time stamps.txt>)`,
      fileLinks,
    );
    const buttons = [...document.querySelectorAll<HTMLButtonElement>(".md-file-link")];
    expect(buttons.map((button) => button.textContent)).toEqual(["the video", "again", "times"]);
    await act(async () => buttons[2]?.click());
    expect(fileLinks.open).toHaveBeenCalledWith({ path: "final/time stamps.txt" });
    expect(played()).toEqual([VIDEO]);
  });

  it("plays embedded videos and ones the file list leaves out", async () => {
    await reply("![demo](out/demo.webm)\n\n[more](<C:\\temp\\my clip.mp4>) [web](https://example.com/a.mp4)");
    expect(played()).toEqual(["out/demo.webm", "C:\\temp\\my clip.mp4"]);
  });

  it("drops a mentioned video that cannot play, and names an embedded one", async () => {
    await reply(`![demo](out/demo.webm)\n\n[video](<${VIDEO}>)`);
    await act(async () => {
      for (const video of document.querySelectorAll("video")) video.dispatchEvent(new Event("error"));
    });
    expect(played()).toEqual([]);
    expect(document.querySelector(".chat-image-missing")?.textContent).toBe("demo.webm");
  });
});

describe("web links", () => {
  it("shows the site's icon in links the person sent, and keeps the rest of the text", async () => {
    await renderWithRuntime(<p>{linkedText("see https://github.com/a/b, then\nhttp://localhost:3000")}</p>);
    expect(document.querySelector("p")?.textContent).toBe("see https://github.com/a/b, then\nhttp://localhost:3000");
    const found = [...document.querySelectorAll("button.md-link")];
    expect(found.map((link) => link.textContent)).toEqual(["https://github.com/a/b", "http://localhost:3000"]);
    expect(found[0]?.querySelector("img")?.src).toContain("domain=github.com");
    // A local address is never sent to the icon service.
    expect(found[1]?.querySelector("img")).toBeNull();
    expect(found[1]?.querySelector("svg")).not.toBeNull();
  });

  it("lists each link in the message box once, after typing settles", async () => {
    expect(webLinks("https://a.com https://a.com. (https://b.com/x) https://")).toEqual([
      "https://a.com",
      "https://b.com/x",
    ]);
    vi.useFakeTimers();
    const { rerender } = await mountComposerLinks("");
    await rerender("https://www.github.com/a/");
    expect(document.querySelector(".composer-chip")).toBeNull();
    await act(async () => vi.advanceTimersByTime(400));
    expect(document.querySelector(".composer-chip")?.textContent).toBe("github.com/a");
    await rerender("");
    expect(document.querySelector(".composer-chip")).toBeNull();
  });
});

async function mountComposerLinks(text: string) {
  let update: (next: string) => void = () => undefined;
  const { useState } = await import("react");
  function Host() {
    const [value, setValue] = useState(text);
    update = setValue;
    return <ComposerLinks text={value} />;
  }
  await renderWithRuntime(<Host />);
  return { rerender: (next: string) => act(async () => update(next)) };
}
