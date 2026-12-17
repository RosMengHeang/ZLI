import { describe, expect, it, vi } from "vitest";

import { CrashReporter } from "./CrashReporter.js";

describe("CrashReporter", () => {
  it("opens a prefilled GitHub issue URL when the user chooses Report on GitHub", async () => {
    const showMessageBox = vi.fn(async () => ({ response: 0 }));
    const openExternal = vi.fn(async (_url: string) => {});
    const reporter = new CrashReporter({
      showMessageBox,
      openExternal,
      getVersion: () => "0.1.26",
      platform: "darwin-arm64",
    });

    await reporter.report({
      source: "Main process",
      error: new Error("Failed reading /Users/alex/file.txt"),
    });

    expect(showMessageBox).toHaveBeenCalledOnce();
    expect(openExternal).toHaveBeenCalledOnce();
    const url = openExternal.mock.calls[0]?.[0] ?? "";
    expect(url).toContain("https://github.com/RosMengHeang/ZLI/issues/new?");
    expect(url).toContain("Main+process");
    expect(url).not.toContain("alex");
  });

  it("calls onQuit after a fatal error dialog even when dismissed", async () => {
    const onQuit = vi.fn();
    const reporter = new CrashReporter({
      showMessageBox: vi.fn(async () => ({ response: 1 })),
      openExternal: vi.fn(async () => {}),
      getVersion: () => "0.1.26",
      platform: "win32-x64",
    });

    await reporter.report({ source: "Startup", error: new Error("Port busy"), fatal: true, onQuit });
    expect(onQuit).toHaveBeenCalledOnce();
  });

  it("calls onReload when the user chooses Reload window", async () => {
    const onReload = vi.fn();
    const openExternal = vi.fn(async (_url: string) => {});
    const reporter = new CrashReporter({
      showMessageBox: vi.fn(async () => ({ response: 1 })),
      openExternal,
      getVersion: () => "0.1.26",
      platform: "darwin-arm64",
    });

    await reporter.report({ source: "Renderer crash", error: new Error("crashed"), onReload });
    expect(onReload).toHaveBeenCalledOnce();
    expect(openExternal).not.toHaveBeenCalled();
  });

  it("skips dialogs in automated tests and still invokes onQuit for fatal errors", async () => {
    const showMessageBox = vi.fn(async () => ({ response: 0 }));
    const onQuit = vi.fn();
    const reporter = new CrashReporter({
      showMessageBox,
      openExternal: vi.fn(async () => {}),
      getVersion: () => "0.1.26",
      platform: "linux-x64",
      isTest: true,
    });

    await reporter.report({ source: "Startup", error: new Error("boom"), fatal: true, onQuit });
    expect(showMessageBox).not.toHaveBeenCalled();
    expect(onQuit).toHaveBeenCalledOnce();
  });

  it("deduplicates repeated identical non-fatal errors within the cooldown window", async () => {
    let time = 1000;
    const showMessageBox = vi.fn(async () => ({ response: 1 }));
    const reporter = new CrashReporter({
      showMessageBox,
      openExternal: vi.fn(async () => {}),
      getVersion: () => "0.1.26",
      platform: "darwin-arm64",
      now: () => time,
    });

    await reporter.report({ source: "Main process", error: new Error("repeat") });
    time += 5000;
    await reporter.report({ source: "Main process", error: new Error("repeat") });
    expect(showMessageBox).toHaveBeenCalledOnce();

    time += 31_000;
    await reporter.report({ source: "Main process", error: new Error("repeat") });
    expect(showMessageBox).toHaveBeenCalledTimes(2);
  });

  it("still quits after a fatal error when the dialog cannot be shown", async () => {
    const onQuit = vi.fn();
    const log = vi.fn();
    const reporter = new CrashReporter({
      showMessageBox: vi.fn(async () => {
        throw new Error("no display");
      }),
      openExternal: vi.fn(async () => {}),
      getVersion: () => "0.1.26",
      platform: "linux-x64",
      log,
    });

    await reporter.report({ source: "Startup", error: new Error("Port busy"), fatal: true, onQuit });
    expect(onQuit).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith("warn", expect.stringContaining("no display"));
  });

  it("still quits after a fatal error when opening the issue fails, without rejecting", async () => {
    const onQuit = vi.fn();
    const reporter = new CrashReporter({
      showMessageBox: vi.fn(async () => ({ response: 0 })),
      openExternal: vi.fn(async () => {}),
      getVersion: () => {
        throw new Error("version unavailable");
      },
      platform: "linux-x64",
    });

    await expect(
      reporter.report({ source: "Startup", error: new Error("Port busy"), fatal: true, onQuit }),
    ).resolves.toBeUndefined();
    expect(onQuit).toHaveBeenCalledOnce();
  });

  it("asks again when the window crashes right after the person chose Reload window", async () => {
    const showMessageBox = vi.fn(async () => ({ response: 1 }));
    const onReload = vi.fn();
    const reporter = new CrashReporter({
      showMessageBox,
      openExternal: vi.fn(async () => {}),
      getVersion: () => "0.1.26",
      platform: "darwin-arm64",
      now: () => 1000,
    });

    const crash = { source: "Renderer crash", error: new Error("crashed"), onReload };
    await reporter.report(crash);
    await reporter.report(crash);
    expect(showMessageBox).toHaveBeenCalledTimes(2);
    expect(onReload).toHaveBeenCalledTimes(2);
  });

  it("shows a fatal error even when the same message was just dismissed", async () => {
    const showMessageBox = vi.fn(async () => ({ response: 1 }));
    const onQuit = vi.fn();
    const reporter = new CrashReporter({
      showMessageBox,
      openExternal: vi.fn(async () => {}),
      getVersion: () => "0.1.26",
      platform: "darwin-arm64",
      now: () => 1000,
    });

    await reporter.report({ source: "Startup", error: new Error("boom") });
    await reporter.report({ source: "Startup", error: new Error("boom"), fatal: true, onQuit });
    expect(showMessageBox).toHaveBeenCalledTimes(2);
    expect(onQuit).toHaveBeenCalledOnce();
  });
});
