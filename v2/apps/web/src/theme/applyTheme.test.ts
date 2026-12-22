// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { ZliBridge } from "../runtime/bridge.js";

const setChrome = vi.fn(async (_colors: { background: string; draft?: boolean }) => undefined);

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetModules();
  setChrome.mockClear();
  window.localStorage.clear();
  window.zli = { app: { setChrome } } as unknown as ZliBridge;
});
afterEach(() => {
  vi.useRealTimers();
  delete window.zli;
});

it("sends the window its first color at once, and a draft's color as a draft until it is saved", async () => {
  const { startTheme } = await import("./applyTheme.js");
  const { customThemeFrom } = await import("./customThemes.js");
  const editor = await import("./themeEditorStore.js");
  const stop = startTheme();
  expect(setChrome).toHaveBeenCalledOnce();
  expect(setChrome.mock.lastCall?.[0]).not.toHaveProperty("draft");

  const { THEMES } = await import("@zli-v2/ui/themes");
  editor.openThemeEditor(customThemeFrom(THEMES.midnight, "Mine"), true);
  vi.advanceTimersByTime(200);
  expect(setChrome.mock.lastCall?.[0]).toMatchObject({ background: "#0f0f0f", draft: true });

  editor.saveThemeEditor();
  vi.advanceTimersByTime(200);
  expect(setChrome.mock.lastCall?.[0]).toMatchObject({ background: "#0f0f0f" });
  expect(setChrome.mock.lastCall?.[0]).not.toHaveProperty("draft");
  stop();
});
