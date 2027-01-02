// @vitest-environment jsdom

import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ConfirmDialog } from "./ConfirmDialog.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const roots: Root[] = [];

afterEach(async () => {
  await act(async () => {
    for (const root of roots.splice(0)) root.unmount();
  });
  document.body.replaceChildren();
});

async function render(props: Partial<ComponentProps<typeof ConfirmDialog>> = {}) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const onConfirm = vi.fn();
  const onCancel = vi.fn();
  await act(async () => {
    root.render(
      <ConfirmDialog
        label="Drop stash"
        title="Drop stash 1?"
        detail="This cannot be undone."
        confirmLabel="Drop stash"
        onConfirm={onConfirm}
        onCancel={onCancel}
        {...props}
      />,
    );
  });
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
  if (!dialog) throw new Error("no dialog");
  const press = (text: string) =>
    act(async () => [...dialog.querySelectorAll("button")].find((button) => button.textContent === text)?.click());
  return { dialog, press, onConfirm, onCancel };
}

describe("ConfirmDialog", () => {
  it("warns in red and starts on the safe button", async () => {
    const { dialog, press, onConfirm } = await render();
    expect(dialog.className).toContain("dialog-warning is-danger");
    expect(dialog.getAttribute("aria-label")).toBe("Drop stash");
    expect(document.activeElement?.textContent).toBe("Cancel");
    await press("Drop stash");
    expect(onConfirm).toHaveBeenCalledOnce();
  });

  it("warns in amber when work only stops", async () => {
    const { dialog } = await render({ tone: "caution" });
    expect(dialog.className).toContain("dialog-warning is-caution");
    expect(dialog.querySelector(".btn-danger")).toBeNull();
  });

  it("says why confirming did not go through", async () => {
    const { dialog } = await render({ problem: "Git is busy." });
    expect(dialog.querySelector('[role="alert"]')?.textContent).toBe("Git is busy.");
  });

  it("closes only itself on Escape when it opened from another dialog", async () => {
    const outside = vi.fn();
    window.addEventListener("keydown", outside);
    const { dialog, onCancel } = await render({ stacked: true });
    await act(async () => {
      dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    window.removeEventListener("keydown", outside);
    expect(onCancel).toHaveBeenCalledOnce();
    expect(outside).not.toHaveBeenCalled();
  });

  it("keeps the plain dialog when nothing is lost", async () => {
    const { dialog } = await render({ confirmVariant: "primary" });
    expect(dialog.className).not.toContain("dialog-warning");
    expect(dialog.textContent).toContain("This cannot be undone.");
  });

  it("closes on Escape and on a click outside, but not while it works", async () => {
    const pressEscape = (target: HTMLElement) =>
      act(async () => {
        target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
    const idle = await render();
    await pressEscape(idle.dialog);
    await act(async () => document.querySelector<HTMLElement>(".dialog-scrim")?.click());
    expect(idle.onCancel).toHaveBeenCalledTimes(2);

    document.body.replaceChildren();
    const busy = await render({ busy: true });
    await pressEscape(busy.dialog);
    await act(async () => document.querySelector<HTMLElement>(".dialog-scrim")?.click());
    expect(busy.onCancel).not.toHaveBeenCalled();
  });
});
