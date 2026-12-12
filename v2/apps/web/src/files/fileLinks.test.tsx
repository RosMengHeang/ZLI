// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Markdown } from "../chat/Markdown.js";
import { cleanupRuntimeRenders, renderWithRuntime } from "../review/testRuntime.js";
import type { FileLinks } from "./FileIndex.js";
import { findFileReferences, indexBasenames, parseFileReference } from "./filePaths.js";
import { parseQuickOpenQuery } from "./QuickOpen.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
afterEach(async () => {
  act(() => root?.unmount());
  root = undefined;
  await cleanupRuntimeRenders();
  document.body.replaceChildren();
});

function links(open: FileLinks["open"]): FileLinks {
  const files = new Set(["src/app.ts", "package.json"]);
  const basenames = indexBasenames(files);
  return {
    find: (text) => findFileReferences(text, "C:/repo", files, basenames),
    resolve: (text) => parseFileReference(text, "C:/repo", files, basenames),
    open,
    touch: () => undefined,
  };
}

describe("parseQuickOpenQuery", () => {
  it("splits off a line and column", () => {
    expect(parseQuickOpenQuery(" app.ts:42:7 ")).toEqual({ text: "app.ts", line: 42, column: 7 });
    expect(parseQuickOpenQuery("app.ts:42")).toEqual({ text: "app.ts", line: 42 });
    expect(parseQuickOpenQuery("app")).toEqual({ text: "app" });
  });
});

describe("file references with a line range", () => {
  it("opens a range such as app.ts:20-40 at its first line", () => {
    const files = new Set(["src/app.ts"]);
    const found = findFileReferences("see src/app.ts:20-40 for it", "C:/repo", files);
    expect(found).toHaveLength(1);
    expect(found[0]?.location).toEqual({ path: "src/app.ts", line: 20 });
    expect(parseFileReference("src/app.ts:7:3", "C:/repo", files)).toEqual({ path: "src/app.ts", line: 7, column: 3 });
  });
});

describe("Markdown file links", () => {
  it("turns paths in inline code, links, and plain text into buttons that open the file", async () => {
    const open = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <Markdown
          text={"Changed `src/app.ts:12` and [the manifest](package.json).\nAlso src/app.ts, not `other.ts`."}
          links={links(open)}
        />,
      );
    });
    const buttons = [...container.querySelectorAll<HTMLButtonElement>("button.md-file-link")];
    expect(buttons.map((button) => button.textContent)).toEqual(["src/app.ts:12", "the manifest", "src/app.ts"]);
    expect(container.querySelector("code:not(button code)")?.textContent).toBe("other.ts");
    act(() => buttons[0]?.click());
    expect(open).toHaveBeenCalledWith({ path: "src/app.ts", line: 12 });
    act(() => buttons[1]?.click());
    expect(open).toHaveBeenLastCalledWith({ path: "package.json" });
  });

  it("opens file:// markdown links at the target line", async () => {
    const open = vi.fn();
    const posixFiles = new Set(["src/Sidebar.tsx", "src/my file.ts"]);
    const posixBasenames = indexBasenames(posixFiles);
    const posixLinks: FileLinks = {
      find: (text) => findFileReferences(text, "/home/user/my repo", posixFiles, posixBasenames),
      resolve: (text) => parseFileReference(text, "/home/user/my repo", posixFiles, posixBasenames),
      open,
      touch: () => undefined,
    };
    await renderWithRuntime(
      <Markdown
        text={
          "See [Sidebar.tsx:1911-1925](file:///home/user/my%20repo/src/Sidebar.tsx#L1911-L1925), " +
          "[my file](file:///home/user/my%20repo/src/my%20file.ts#L42), and " +
          "[outside](file:///etc/hosts)."
        }
        links={posixLinks}
      />,
    );
    const buttons = [...document.querySelectorAll<HTMLButtonElement>("button.md-file-link.is-plain")];
    expect(buttons.map((button) => button.textContent)).toEqual(["Sidebar.tsx:1911-1925", "my file"]);
    expect(document.querySelector(".md-link.is-inert")?.textContent).toBe("outside");
    act(() => buttons[0]?.click());
    expect(open).toHaveBeenCalledWith({ path: "src/Sidebar.tsx", line: 1911 });
    act(() => buttons[1]?.click());
    expect(open).toHaveBeenLastCalledWith({ path: "src/my file.ts", line: 42 });
  });

  it("opens Windows file:///C:/ markdown links at the target line", async () => {
    const open = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(<Markdown text="See [app.ts:12](file:///C:/repo/src/app.ts#L12-L20)." links={links(open)} />);
    });
    const button = container.querySelector<HTMLButtonElement>("button.md-file-link.is-plain");
    expect(button?.textContent).toBe("app.ts:12");
    act(() => button?.click());
    expect(open).toHaveBeenCalledWith({ path: "src/app.ts", line: 12 });
  });

  it("leaves text alone without links", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(<Markdown text="See `src/app.ts`." />);
    });
    expect(container.querySelector("button")).toBeNull();
    expect(container.querySelector("code")?.textContent).toBe("src/app.ts");
  });
});
