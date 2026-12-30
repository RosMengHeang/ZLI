// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import type { ContextUsage } from "../usage/usage.js";
import { ContextMeter, contextTone, type SessionUsage } from "./ContextMeter.js";
import { type CompactAction, CompactActionContext } from "./compactAction.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

afterEach(() => {
  document.body.replaceChildren();
});

function render(context: ContextUsage | undefined, session?: SessionUsage) {
  const host = document.createElement("div");
  document.body.append(host);
  act(() => createRoot(host).render(<ContextMeter agentName="Droid" context={context} session={session} />));
  return host.querySelector<HTMLButtonElement>(".composer-context");
}

/** The share of the ring's length the fill arc draws. */
function ringFill(meter: HTMLElement | null | undefined): number | undefined {
  const fill = meter?.querySelector<SVGCircleElement>(".context-ring-fill");
  if (!fill) return undefined;
  const [drawn, length] = (fill.getAttribute("stroke-dasharray") ?? "").split(" ").map(Number);
  return drawn !== undefined && length ? Math.round((drawn / length) * 1000) / 1000 : undefined;
}

describe("ContextMeter", () => {
  it("is a ring button that fills with the share of the window used", () => {
    const meter = render({ tokens: 68_000, window: 200_000 });
    expect(meter?.tagName).toBe("BUTTON");
    expect(meter?.getAttribute("aria-label")).toBe("Context: 34% used");
    expect(meter?.querySelector(".context-meter-label")?.textContent).toBe("34%");
    expect(ringFill(meter)).toBe(0.34);
    expect(meter?.querySelector(".context-ring-off")).not.toBeNull();
  });

  it("is green, then amber from 80%, then red when the window is full", () => {
    expect(contextTone(79)).toBe("ok");
    expect(contextTone(80)).toBe("warn");
    expect(contextTone(99)).toBe("warn");
    expect(contextTone(100)).toBe("full");
    expect(render({ tokens: 150_000, window: 200_000 })?.classList.contains("is-ok")).toBe(true);
    expect(render({ tokens: 160_000, window: 200_000 })?.classList.contains("is-warn")).toBe(true);
    const full = render({ tokens: 230_000, window: 200_000 });
    expect(full?.classList.contains("is-full")).toBe(true);
    // More tokens than the window still draws one full ring, not more.
    expect(ringFill(full)).toBe(1);
  });

  it("shows the share, the counts, a bar, and the last turn's breakdown on hover", () => {
    const meter = render({ tokens: 180_000, window: 200_000, turn: { input: 12_000, cached: 9_000, output: 800 } });
    act(() => meter?.dispatchEvent(new MouseEvent("pointerover", { bubbles: true })));
    const popup = document.querySelector('[role="tooltip"].context-popup');
    expect(popup?.classList.contains("zli-glass")).toBe(true);
    expect(popup?.querySelector(".context-popup-percent")?.textContent).toBe("90% used");
    expect(popup?.querySelector(".context-popup-tokens")?.textContent).toBe("180k of 200k tokens");
    expect(popup?.querySelector<HTMLElement>(".zli-ticks")?.style.getPropertyValue("--p")).toBe("90%");
    expect([...(popup?.querySelectorAll(".context-popup-row") ?? [])].map((row) => row.textContent)).toEqual([
      "Input12k",
      "Cached9k · 75%",
      "Output800",
    ]);
    expect(popup?.querySelector(".context-popup-note")).toBeNull();
    expect(meter?.getAttribute("aria-describedby")).toBe(popup?.id);
    act(() => meter?.dispatchEvent(new MouseEvent("pointerout", { bubbles: true })));
    expect(document.querySelector(".context-popup")).toBeNull();
  });

  it("says when a turn mostly missed the prompt cache", () => {
    const meter = render({ tokens: 60_000, turn: { input: 60_000, cached: 6_000, output: 500, cacheMissed: true } });
    act(() => meter?.dispatchEvent(new MouseEvent("pointerover", { bubbles: true })));
    expect(document.querySelector(".context-popup-note")?.textContent).toBe(
      "Most of this turn was sent without the prompt cache, so it used more of your plan's limit.",
    );
  });

  it("shows the minutes left on the prompt cache, then that it expired", () => {
    const host = document.createElement("div");
    document.body.append(host);
    const context: ContextUsage = { tokens: 9_000, cacheExpiresAt: 10_000_000 };
    const show = (now: number) => {
      act(() => createRoot(host).render(<ContextMeter agentName="Droid" context={context} now={() => now} />));
      act(() =>
        host.querySelector(".composer-context")?.dispatchEvent(new MouseEvent("pointerover", { bubbles: true })),
      );
      const popup = document.querySelector(".context-popup");
      const text = popup?.querySelector(".context-popup-cache, .context-popup-note")?.textContent;
      act(() =>
        host.querySelector(".composer-context")?.dispatchEvent(new MouseEvent("pointerout", { bubbles: true })),
      );
      return text;
    };
    expect(show(10_000_000 - 38 * 60_000 - 5_000)).toBe("Prompt cache: 38 min left");
    expect(show(10_000_000 + 1)).toBe("Prompt cache expired. The next message rereads this thread at full price.");
  });

  it("stays as an empty ring that says so when the agent has not reported its context", () => {
    const meter = render(undefined);
    expect(meter?.getAttribute("aria-label")).toBe("Context: no reading yet");
    expect(meter?.textContent).toBe("");
    expect(ringFill(meter)).toBeUndefined();
    act(() => meter?.dispatchEvent(new MouseEvent("pointerover", { bubbles: true })));
    expect(document.querySelector(".context-popup-tokens")?.textContent).toBe("No reading from Droid yet.");
    expect(document.querySelector(".context-popup")?.textContent).not.toMatch(/\d/u);
  });

  it("shows the token count alone when the agent does not report its window", () => {
    const meter = render({ tokens: 4_200 });
    expect(meter?.getAttribute("aria-label")).toBe("Context: 4.2k tokens");
    expect(meter?.querySelector(".context-meter-label")?.textContent).toBe("4.2k");
    expect(ringFill(meter)).toBeUndefined();
    act(() => meter?.dispatchEvent(new MouseEvent("pointerover", { bubbles: true })));
    expect(document.querySelector(".context-popup .zli-ticks")).toBeNull();
  });

  it("lists what the session read and wrote, which the computer column used to show", () => {
    const meter = render(
      { tokens: 14_000, window: 200_000 },
      {
        total: 1_000,
        rows: [
          { id: "cached", label: "Cache read", tokens: 800, share: 0.8 },
          { id: "uncached", label: "Uncached input", tokens: 100, share: 0.1 },
          { id: "output", label: "Output", tokens: 100, share: 0.1 },
        ],
      },
    );
    act(() => meter?.dispatchEvent(new MouseEvent("pointerover", { bubbles: true })));
    const session = document.querySelector(".context-popup-session");
    expect(session?.querySelector(".context-popup-section")?.textContent).toBe("Session usage1k tokens");
    expect([...(session?.querySelectorAll(".context-popup-row") ?? [])].map((row) => row.textContent)).toEqual([
      "Cache read80080%",
      "Uncached input10010%",
      "Output10010%",
    ]);
  });

  it("pins the popup open on click and closes it on a second click or a press outside", () => {
    const meter = render({ tokens: 14_000, window: 200_000 });
    act(() => meter?.click());
    expect(meter?.getAttribute("aria-expanded")).toBe("true");
    const popup = document.querySelector('[role="dialog"].context-popup');
    expect(popup?.getAttribute("aria-label")).toBe("Context");
    expect(meter?.getAttribute("aria-controls")).toBe(popup?.id);
    // Moving the pointer away keeps a pinned popup.
    act(() => meter?.dispatchEvent(new MouseEvent("pointerout", { bubbles: true })));
    expect(document.querySelector(".context-popup")).not.toBeNull();
    act(() => meter?.click());
    expect(meter?.getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector(".context-popup")).toBeNull();
    act(() => meter?.click());
    act(() => document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })));
    expect(document.querySelector(".context-popup")).toBeNull();
  });
});

describe("ContextMeter compacting", () => {
  const roots: Root[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) act(() => root.unmount());
  });

  function renderWith(action: CompactAction) {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    roots.push(root);
    act(() =>
      root.render(
        <CompactActionContext.Provider value={action}>
          <ContextMeter agentName="Droid" context={{ tokens: 180_000, window: 200_000 }} />
        </CompactActionContext.Provider>,
      ),
    );
    return host.querySelector<HTMLButtonElement>(".composer-context");
  }

  it("keeps the popup open on click and compacts from it", () => {
    const calls: string[] = [];
    const meter = renderWith({ status: "ready", run: () => calls.push("compact"), autoAt: 0.85 });
    act(() => meter?.click());
    const popup = document.querySelector('[role="dialog"].context-popup');
    expect(meter?.getAttribute("aria-expanded")).toBe("true");
    expect(popup?.textContent).toContain("Compacts by itself at 85% after a turn ends.");
    const button = [...(popup?.querySelectorAll("button") ?? [])].find((entry) => entry.textContent === "Compact now");
    expect(document.activeElement).toBe(button);
    act(() => button?.click());
    expect(calls).toEqual(["compact"]);
    expect(document.querySelector(".context-popup")).toBeNull();
  });

  it("shows why it cannot compact", () => {
    const meter = renderWith({ status: "unavailable", run: () => undefined, note: "Nothing to compact yet." });
    act(() => meter?.click());
    const button = document.querySelector<HTMLButtonElement>(".context-popup-compact button");
    expect(button?.disabled).toBe(true);
    expect(document.querySelector(".context-popup-compact")?.textContent).toContain("Nothing to compact yet.");
  });

  it("says when a compaction is running", () => {
    const running = renderWith({ status: "compacting", run: () => undefined });
    act(() => running?.click());
    expect(document.querySelector(".context-popup-compact button")?.textContent).toContain("Compacting…");
  });

  it("closes a pinned popup on Escape", () => {
    const meter = renderWith({ status: "ready", run: () => undefined });
    act(() => meter?.click());
    act(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
    expect(document.querySelector(".context-popup")).toBeNull();
  });
});
