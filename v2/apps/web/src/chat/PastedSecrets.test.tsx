// @vitest-environment jsdom
import { act, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import type { ZliBridge } from "../runtime/bridge.js";
import { RuntimeProvider } from "../runtime/RuntimeProvider.js";
import { insertAtCaret, PasteGuard, usePastedSecrets } from "./PastedSecrets.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PROJECT = "40000000-0000-4000-8000-000000000001";
const KEY = ["sk", "live", "aB3dE5fG7hJ9kL2mN4pQ6rS8"].join("_");
const REF = `STRIPE_SECRET_KEY:${"c".repeat(22)}`;

function Box({ projectId }: { projectId: string | undefined }) {
  const box = useRef<HTMLTextAreaElement>(null);
  const [draft, setDraft] = useState("Hi ");
  const secrets = usePastedSecrets({
    projectId,
    box,
    onText: (text) => setDraft((current) => insertAtCaret(box.current, current, text)),
  });
  return (
    <>
      {secrets.notice}
      <textarea ref={box} value={draft} onChange={(event) => setDraft(event.target.value)} onPaste={secrets.hold} />
    </>
  );
}

describe("pasted secrets", () => {
  let root: Root;
  let host: HTMLElement;
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  const setup = (projectId: string | undefined, respond: () => unknown = () => undefined) => {
    const sent: Record<string, unknown>[] = [];
    const bridge = {
      runtime: {
        dispatch: async (message: { command: Record<string, unknown> }) => {
          sent.push(message.command);
          return respond();
        },
        onProjection: () => () => undefined,
        getProjection: async () => undefined,
      },
      app: {},
    } as unknown as ZliBridge;
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() =>
      root.render(
        <RuntimeProvider bridge={bridge}>
          <Box projectId={projectId} />
        </RuntimeProvider>,
      ),
    );
    const box = host.querySelector("textarea") as HTMLTextAreaElement;
    const paste = (text: string) => {
      const event = new Event("paste", { bubbles: true, cancelable: true });
      Object.assign(event, { clipboardData: { getData: () => text, files: [] } });
      act(() => void box.dispatchEvent(event));
      return event.defaultPrevented;
    };
    const click = (name: string) =>
      act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent === name)?.click());
    return { sent, box, paste, click };
  };

  it("lets ordinary text through", () => {
    const { paste } = setup(PROJECT);
    expect(paste("fix the login page")).toBe(false);
    expect(host.querySelector("section")).toBeNull();
  });

  it("saves the key and puts its code in the message instead", async () => {
    const { box, paste, click, sent } = setup(PROJECT, () => ({ accepted: true, result: { refs: [REF] } }));
    expect(paste(`pay with ${KEY} please`)).toBe(true);
    expect(box.value).toBe("Hi ");
    expect(host.innerHTML).not.toContain(KEY);
    await click("Save secret");
    expect(sent).toEqual([
      { type: "secrets.save", projectId: PROJECT, secrets: [{ name: "STRIPE_SECRET_KEY", value: KEY }] },
    ]);
    expect(box.value).toContain(`zli secret run ${REF} -- <command>`);
    expect(box.value).not.toContain(KEY);
    expect(host.querySelector("section")).toBeNull();
  });

  it("keeps the paste out of the message when saving fails, without showing the key", async () => {
    const { box, paste, click } = setup(PROJECT, () => {
      throw new Error(`bad value ${KEY}`);
    });
    paste(KEY);
    await click("Save secret");
    expect(host.textContent).toContain("ZLI could not save it");
    expect(host.innerHTML).not.toContain(KEY);
    expect(box.value).toBe("Hi ");
  });

  it("pastes as text only when the person says so, and offers no saving without a project", async () => {
    const { box, paste, click } = setup(undefined);
    paste(KEY);
    expect(host.textContent).not.toContain("Save secret");
    await click("Cancel");
    expect(box.value).toBe("Hi ");
    paste(KEY);
    await click("Paste as text");
    expect(box.value).toContain(KEY);
  });

  it("never saves a paste to a project switched to later", async () => {
    const other = "40000000-0000-4000-8000-000000000002";
    const answer: { resolve?: (value: unknown) => void } = {};
    const sent: Record<string, unknown>[] = [];
    const bridge = {
      runtime: {
        dispatch: (message: { command: Record<string, unknown> }) => {
          sent.push(message.command);
          return new Promise((resolve) => {
            answer.resolve = resolve;
          });
        },
        onProjection: () => () => undefined,
        getProjection: async () => undefined,
      },
      app: {},
    } as unknown as ZliBridge;
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    const show = (projectId: string) =>
      act(() =>
        root.render(
          <RuntimeProvider bridge={bridge}>
            <Box projectId={projectId} />
          </RuntimeProvider>,
        ),
      );
    show(PROJECT);
    const paste = Object.assign(new Event("paste", { bubbles: true, cancelable: true }), {
      clipboardData: { getData: () => KEY },
    });
    act(() => void host.querySelector("textarea")?.dispatchEvent(paste));
    await act(async () =>
      [...host.querySelectorAll("button")].find((entry) => entry.textContent === "Save secret")?.click(),
    );
    show(other);
    expect(host.querySelector(".pasted-secrets")).toBeNull();
    show(PROJECT);
    expect(host.querySelector(".pasted-secrets")).toBeNull();
    await act(async () => answer.resolve?.({ accepted: true, result: { refs: [REF] } }));
    expect(host.querySelector("textarea")?.value).toBe("Hi ");
    expect(sent.map((command) => command.projectId)).toEqual([PROJECT]);
  });

  it("guards a box it wraps, keeps to the box's length, and leaves other text alone", async () => {
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    let shown = "";
    let left = 0;
    let entered = 0;
    function Task() {
      const [title, setTitle] = useState("Use ");
      shown = title;
      return (
        <PasteGuard value={title} onChange={setTitle}>
          <input
            maxLength={20}
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            onBlur={() => {
              left += 1;
            }}
            onKeyDown={() => {
              entered += 1;
            }}
          />
        </PasteGuard>
      );
    }
    act(() =>
      root.render(
        <RuntimeProvider
          bridge={
            {
              runtime: { onProjection: () => () => undefined, getProjection: async () => undefined },
              app: {},
            } as unknown as ZliBridge
          }
        >
          <Task />
        </RuntimeProvider>,
      ),
    );
    const paste = (text: string) => {
      const event = Object.assign(new Event("paste", { bubbles: true, cancelable: true }), {
        clipboardData: { getData: () => text },
      });
      act(() => void host.querySelector("input")?.dispatchEvent(event));
      return event.defaultPrevented;
    };
    expect(paste("plain words")).toBe(false);
    expect(paste(KEY)).toBe(true);
    expect(shown).toBe("Use ");
    // A box that takes its text on Enter or on leaving it waits for the choice.
    const leave = () => {
      const input = host.querySelector("input");
      act(() => void input?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
      act(() => void input?.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
      return [entered, left];
    };
    expect(leave()).toEqual([0, 0]);
    const asText = [...host.querySelectorAll("button")].find((entry) => entry.textContent === "Paste as text");
    act(() => asText?.click());
    expect(shown).toBe(`Use ${KEY}`.slice(0, 20));
    expect(leave()).toEqual([1, 1]);
  });
});
