import type { DesktopWarning } from "@zli-v2/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { type WarningAsk, WarningRequests } from "./WarningRequests.js";

const quit: WarningAsk = {
  tone: "caution",
  title: "Quit ZLI?",
  message: "An agent is still working.",
  confirmLabel: "Quit anyway",
};
const id = (count: number) => `00000000-0000-4000-8000-00000000000${count}`;

function setup(options: { visible?: boolean; nativeAnswer?: boolean } = {}) {
  let visible = options.visible ?? true;
  let count = 0;
  const shown: Array<DesktopWarning | undefined> = [];
  const askNatively = vi.fn(async () => options.nativeAnswer ?? false);
  const requests = new WarningRequests({
    canShow: () => visible,
    show: (warning) => shown.push(warning),
    askNatively,
    newId: () => id(++count),
    showWithinMs: 1_000,
  });
  return { requests, shown, askNatively, setVisible: (next: boolean) => (visible = next) };
}

const settled = () => vi.advanceTimersByTimeAsync(0);

describe("WarningRequests", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it.each([true, false])("gives back the person's answer from the window (%s)", async (confirmed) => {
    const h = setup();
    const answer = h.requests.ask(quit);
    await settled();
    expect(h.shown).toEqual([{ requestId: id(1), ...quit }]);
    h.requests.shown(id(1));
    await vi.advanceTimersByTimeAsync(60_000);
    h.requests.answer({ requestId: id(1), confirmed });
    await expect(answer).resolves.toBe(confirmed);
    expect(h.shown.at(-1)).toBeUndefined();
    expect(h.requests.current()).toBeUndefined();
    expect(h.askNatively).not.toHaveBeenCalled();
  });

  it("uses the system dialog when the window is hidden", async () => {
    const h = setup({ visible: false, nativeAnswer: true });
    await expect(h.requests.ask(quit)).resolves.toBe(true);
    expect(h.shown).toEqual([]);
    expect(h.askNatively).toHaveBeenCalledWith(quit);
  });

  it("uses the system dialog when the page never shows the question", async () => {
    const h = setup({ nativeAnswer: true });
    const answer = h.requests.ask(quit);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(answer).resolves.toBe(true);
    expect(h.shown.at(-1)).toBeUndefined();
  });

  it("moves an open question to the system dialog when the page is lost", async () => {
    const h = setup({ nativeAnswer: true });
    const answer = h.requests.ask(quit);
    await settled();
    h.requests.shown(id(1));
    h.requests.pageLost();
    await expect(answer).resolves.toBe(true);
    expect(h.askNatively).toHaveBeenCalledOnce();
  });

  it("takes hiding the window as a no, so the next quit can ask again", async () => {
    const h = setup();
    const answer = h.requests.ask(quit);
    await settled();
    h.requests.shown(id(1));
    h.requests.windowHidden();
    await expect(answer).resolves.toBe(false);
    expect(h.askNatively).not.toHaveBeenCalled();
    h.setVisible(false);
    await h.requests.ask(quit);
    expect(h.askNatively).toHaveBeenCalledOnce();
  });

  it("asks one question at a time and ignores answers to another one", async () => {
    const h = setup();
    const first = h.requests.ask(quit);
    const second = h.requests.ask({ ...quit, title: "Delete trial-vm?", tone: "danger" });
    await settled();
    expect(h.shown).toHaveLength(1);
    h.requests.answer({ requestId: id(2), confirmed: true });
    expect(h.requests.current()?.requestId).toBe(id(1));
    h.requests.answer({ requestId: id(1), confirmed: false });
    await expect(first).resolves.toBe(false);
    await settled();
    expect(h.requests.current()).toMatchObject({ requestId: id(2), title: "Delete trial-vm?" });
    h.requests.answer({ requestId: id(1), confirmed: true });
    expect(h.requests.current()?.requestId).toBe(id(2));
    h.requests.answer({ requestId: id(2), confirmed: true });
    await expect(second).resolves.toBe(true);
  });

  it("still asks the next question after the system dialog failed", async () => {
    const h = setup({ visible: false });
    h.askNatively.mockRejectedValueOnce(new Error("no display"));
    await expect(h.requests.ask(quit)).rejects.toThrow("no display");
    await expect(h.requests.ask(quit)).resolves.toBe(false);
  });
});
