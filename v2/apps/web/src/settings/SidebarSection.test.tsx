// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import { RuntimeProvider } from "../runtime/RuntimeProvider.js";
import { DEFAULT_SETTINGS, readAppSettings, updateAppSettings } from "./appSettings.js";
import { SidebarSection } from "./SidebarSection.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  window.localStorage.clear();
  updateAppSettings(() => structuredClone(DEFAULT_SETTINGS));
});

function render() {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root?.render(
      <RuntimeProvider bridge={undefined}>
        <SidebarSection />
      </RuntimeProvider>,
    ),
  );
}
const line = (editor: string, name: string) => {
  const node = [...document.querySelectorAll(`fieldset[aria-label="${editor}"] .line-editor-line`)].find(
    (entry) => entry.querySelector(".line-editor-label")?.textContent === name,
  );
  if (!node) throw new Error(`No ${name} in ${editor}`);
  return node;
};
const items = (editor: string, name: string) =>
  [...line(editor, name).querySelectorAll("[data-drag-id]")].map((node) => node.textContent);
const piece = (id: string) => {
  const node = document.querySelector<HTMLButtonElement>(`[data-drag-id="${id}"]`);
  if (!node) throw new Error(`No ${id}`);
  return node;
};
const preview = () => document.querySelector(".sidebar-preview");
const custom = () => readAppSettings().sidebarCustom;
const press = (node: EventTarget, key: string) =>
  act(() => {
    node.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });

describe("Settings > Appearance > Sidebar", () => {
  it("shows a chat's lines as they are, and previews them", () => {
    render();
    expect(items("Each chat", "Line 1")).toEqual(["Agent", "Title", "Time"]);
    expect(items("Each chat", "Line 2")).toEqual(["Project", "Pull request", "Branch"]);
    expect(items("Each chat", "Hidden")).toEqual(["Changed lines"]);
    expect(preview()?.querySelectorAll(".session-row.is-activity")).toHaveLength(3);
    expect(preview()?.querySelectorAll(".sidebar-nav .sidebar-team")).toHaveLength(1);
  });

  it("greys the sample chat that is clicked, and keeps the toolbar a picture", () => {
    render();
    const rows = () => [...(preview()?.querySelectorAll<HTMLButtonElement>(".session-row") ?? [])];
    act(() => rows()[2]?.click());
    expect(rows().map((row) => row.classList.contains("is-active"))).toEqual([false, false, true]);
    expect(preview()?.querySelector(".sidebar-nav")?.closest("[inert]")).not.toBeNull();
  });

  it("hides and shows with a click, and the preview follows at once", () => {
    render();
    act(() => piece("branch").click());
    expect(preview()?.querySelector(".activity-branch")).toBeNull();
    act(() => piece("changes").click());
    expect(preview()?.querySelectorAll(".chat-changes")).toHaveLength(3);
    act(() => piece("title").click());
    expect(items("Each chat", "Line 1")).toEqual(["Agent", "Title", "Changed lines", "Time"]);
    act(() => piece("buddies").click());
    expect(items("Toolbar", "Hidden")).toEqual(["Buddies"]);
    expect(preview()?.querySelector(".sidebar-team")).toBeNull();
  });

  it("moves with the arrow keys and keeps the focus", () => {
    render();
    act(() => piece("branch").focus());
    press(piece("branch"), "ArrowLeft");
    expect(items("Each chat", "Line 2")).toEqual(["Project", "Branch", "Pull request"]);
    press(piece("branch"), "ArrowUp");
    expect(items("Each chat", "Line 1")).toEqual(["Agent", "Branch", "Title", "Time"]);
    expect(document.activeElement).toBe(piece("branch"));
    press(piece("title"), "ArrowDown");
    expect(items("Each chat", "Line 1")).toContain("Title");
    press(piece("new"), "ArrowRight");
    expect(items("Toolbar", "Line 1")).toEqual(["Search", "Add project", "New chat"]);
    press(piece("prs"), "ArrowDown");
    expect(items("Toolbar", "Hidden")).toEqual(["Pull requests"]);
    press(piece("prs"), "ArrowUp");
    expect(items("Toolbar", "Line 3")).toEqual(["Pull requests"]);
    expect(document.activeElement).toBe(piece("prs"));
  });

  it("drags between lines, and the click that ends the drag hides nothing", () => {
    render();
    for (const [index, name] of ["Line 1", "Line 2", "Hidden"].entries()) {
      const node = line("Each chat", name) as HTMLElement;
      node.getBoundingClientRect = () => new DOMRect(0, index * 40, 400, 30);
      for (const [at, button] of [...node.querySelectorAll("[data-drag-id]")].entries())
        button.getBoundingClientRect = () => new DOMRect(at * 100, index * 40, 90, 30);
    }
    const pointer = (target: EventTarget, type: string, x: number, y: number) =>
      act(() => {
        const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y });
        Object.assign(event, { pointerId: 1, pointerType: "mouse" });
        target.dispatchEvent(event);
      });
    pointer(piece("branch"), "pointerdown", 210, 50);
    pointer(window, "pointermove", 205, 10);
    expect(document.querySelector(".drag-ghost")).not.toBeNull();
    expect(document.querySelectorAll(".line-editor-mark")).toHaveLength(1);
    press(window, "Escape");
    expect(custom().chat).toBeUndefined();
    pointer(piece("branch"), "pointerdown", 210, 50);
    pointer(window, "pointermove", 205, 10);
    pointer(window, "pointerup", 205, 10);
    act(() => {
      piece("branch").dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    });
    expect(document.querySelector(".drag-ghost")).toBeNull();
    expect(custom().chat).toEqual([
      ["agent", "title", "branch", "time"],
      ["project", "pr"],
    ]);
  });

  it("gives every button its own line, and names the ones that have one", () => {
    render();
    const name = () => preview()?.querySelector(".sidebar-new-agent .sidebar-nav-label")?.textContent;
    expect(name()).toBeUndefined();
    act(() => piece("new").focus());
    for (let step = 0; step < 3; step += 1) press(piece("new"), "ArrowDown");
    press(piece("add"), "ArrowDown");
    press(piece("add"), "ArrowDown");
    press(piece("add"), "ArrowDown");
    press(piece("add"), "ArrowDown");
    expect(custom().toolbar).toEqual([["search"], ["buddies"], ["prs"], ["new"], ["add"]]);
    expect(name()).toBe("New chat");
    act(() => document.querySelector<HTMLButtonElement>('[aria-label="Move line 4 up"]')?.click());
    expect(custom().toolbar?.[2]).toEqual(["new"]);
  });

  it("puts a box around a button and makes it long or short from its menu", () => {
    render();
    const pick = (button: string, choice: string) => {
      act(() => document.querySelector<HTMLButtonElement>(`[aria-label="${button} look"]`)?.click());
      const item = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemcheckbox"]')].find(
        (node) => node.textContent === choice,
      );
      const was = item?.getAttribute("aria-checked");
      act(() => item?.click());
      return was;
    };
    expect(pick("Pull requests", "Box around")).toBe("false");
    expect(pick("New chat", "Long")).toBe("false");
    // One long button on a line: Search gave way.
    expect(preview()?.querySelector(".sidebar-search.is-boxed.is-short")).not.toBeNull();
    const shown = preview()?.querySelector(".sidebar-new-agent");
    expect(shown?.classList.contains("is-boxed")).toBe(true);
    expect(shown?.textContent).toBe("New chat");
    expect(pick("New chat", "Box around")).toBe("true");
    expect(pick("Search", "Long")).toBe("false");
    expect(preview()?.querySelector(".sidebar-new-agent")?.textContent).toBe("");
    expect(custom().looks).toEqual({ prs: { box: true }, new: { box: false }, search: { long: true } });
    expect(custom().toolbar).toBeUndefined();
  });

  it("previews projects, where a chat does not offer its project", () => {
    updateAppSettings((current) => ({ ...current, sidebarView: "projects" }));
    render();
    expect(preview()?.querySelectorAll(".sidebar-project")).toHaveLength(2);
    expect(items("Each chat", "Hidden")).not.toContain("Project");
  });

  it("resets the sidebar, and leaves the theme and colors", () => {
    const look = { background: "tint" as const, color: "#112233", strength: 30, density: "compact" as const };
    updateAppSettings((current) => ({
      ...current,
      theme: "tide",
      sidebarLook: look,
      sidebarCustom: { toolbar: [["search"]], chat: [["title"]] },
    }));
    render();
    const reset = [...document.querySelectorAll("button")].find((button) => button.textContent === "Reset");
    act(() => reset?.click());
    expect(readAppSettings()).toEqual({ ...DEFAULT_SETTINGS, theme: "tide", sidebarLook: look });
  });
});
