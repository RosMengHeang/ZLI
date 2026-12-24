// @vitest-environment jsdom

import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { FileLinks } from "../files/FileIndex.js";
import { findFileReferences, indexBasenames, parseFileReference } from "../files/filePaths.js";
import { cleanupRuntimeRenders, renderWithRuntime } from "../review/testRuntime.js";
import { ChatImageScope } from "./ChatImage.js";
import { ComposerLinks, linkedText, webLinks } from "./LinkedText.js";
import { Markdown } from "./Markdown.js";
import { linkLabel } from "./Sources.js";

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

  it("plays a video tag in place, with its label as the caption", async () => {
    const recording = "C:/Users/me/accounts/a1/.factory/temp/capture/machines/demo.mp4";
    await reply(
      `Here:\n\n<video src="${recording}" label="Open another chat"></video>\n\n<video controls src='${VIDEO}'>No player</video> after\n\nSaved \`${recording}\``,
    );
    expect(played()).toEqual([recording, VIDEO]);
    expect([...document.querySelectorAll(".chat-video-name")].map((name) => name.textContent)).toEqual([
      "Open another chat",
      "1 Cloud Computing - all 27 questions.mp4",
    ]);
    expect(document.body.textContent).not.toContain("<");
    expect(document.body.textContent).not.toContain("No player");
  });

  it("keeps a video tag as text in code, and never loads one from the web", async () => {
    await reply(
      'Use `<video src="a.mp4">` or <video data-src="b.mp4"> <video src="https://example.com/c.mp4"></video>',
    );
    expect(played()).toEqual([]);
    expect(document.querySelector("code")?.textContent).toBe('<video src="a.mp4">');
    expect(document.body.textContent).toContain('<video data-src="b.mp4">');
    expect(document.querySelector<HTMLButtonElement>("button.md-link")?.title).toContain("https://example.com/c.mp4");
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
    expect(found[0]?.querySelector(".is-logo svg")).not.toBeNull();
    // A local address is never sent to the icon service.
    expect(found[1]?.querySelector("img")).toBeNull();
    expect(found[1]?.querySelector("svg")).not.toBeNull();
  });

  it("names pull requests and issues by number, and keeps a label someone wrote", async () => {
    const pull = "https://github.com/a/b/pull/255";
    await reply(`${pull} and ${pull}/files#r1, [the fix](${pull}), https://example.com/a`);
    const found = [...document.querySelectorAll<HTMLButtonElement>("button.md-link")];
    expect(found.map((link) => link.textContent)).toEqual(["PR #255", "PR #255", "the fix", "https://example.com/a"]);
    expect(found[0]?.title).toBe(`Open ${pull} in your browser`);
    expect(found[3]?.querySelector("img")?.src).toContain("domain=example.com");
    expect(linkLabel("https://github.com/a/b/issues/12#issuecomment-1")).toBe("Issue #12");
    expect(linkLabel("https://gitlab.com/group/sub/app/-/merge_requests/7")).toBe("MR !7");
    for (const url of ["https://github.com/a/b/pulls", "https://github.com/a/b/pull/new", "https://a.com/pull/3"]) {
      expect(linkLabel(url)).toBe(url);
    }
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
