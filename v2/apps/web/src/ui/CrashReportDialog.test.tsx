// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CrashReportDialog, shouldIgnoreRendererError } from "./CrashReportDialog.js";
import { ErrorBoundary } from "./ErrorBoundary.js";

function installBridgeMock(openExternal: (url: string) => Promise<void>) {
  (window as unknown as { zli?: unknown }).zli = {
    app: {
      getVersion: vi.fn(async () => "0.1.26"),
      openExternal,
    },
  };
}

afterEach(() => {
  delete (window as unknown as { zli?: unknown }).zli;
  document.body.innerHTML = "";
});

describe("CrashReportDialog", () => {
  it("ignores noisy ResizeObserver loop messages", () => {
    expect(shouldIgnoreRendererError("ResizeObserver loop completed with undelivered notifications.")).toBe(true);
    expect(shouldIgnoreRendererError("Cannot read properties of undefined")).toBe(false);
  });

  it("pops up on an uncaught window error and opens a prefilled GitHub issue", async () => {
    const openExternal = vi.fn(async (_url: string) => {});
    installBridgeMock(openExternal);

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<CrashReportDialog />);
    });

    await act(async () => {
      window.dispatchEvent(
        new ErrorEvent("error", {
          error: new Error("Crash in /Users/pat/project/index.ts"),
          message: "Crash in /Users/pat/project/index.ts",
        }),
      );
    });

    expect(document.body.textContent).toContain("Something went wrong");
    expect(document.body.textContent).toContain("Crash in /Users/<user>/project/index.ts");

    const reportBtn = Array.from(document.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Report on GitHub"),
    );
    expect(reportBtn).toBeDefined();

    await act(async () => {
      reportBtn?.click();
    });

    expect(openExternal).toHaveBeenCalledOnce();
    const url = openExternal.mock.calls[0]?.[0] ?? "";
    expect(url).toContain("https://github.com/RosMengHeang/ZLI/issues/new?");
    expect(url).toContain("0.1.26");
    expect(url).not.toContain("pat");

    await act(async () => {
      root.unmount();
    });
  });
});

describe("CrashReportDialog closing", () => {
  it("closes on Escape and on Dismiss, and ignores cross-origin Script error events", async () => {
    installBridgeMock(vi.fn(async () => {}));
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<CrashReportDialog />);
    });

    await act(async () => {
      window.dispatchEvent(new ErrorEvent("error", { message: "Script error." }));
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    await act(async () => {
      window.dispatchEvent(new ErrorEvent("error", { error: new Error("first failure") }));
    });
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();
    await act(async () => {
      dialog?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    await act(async () => {
      window.dispatchEvent(new ErrorEvent("error", { error: new Error("second failure") }));
    });
    const dismiss = Array.from(document.querySelectorAll("button")).find((b) => b.textContent === "Dismiss");
    await act(async () => {
      dismiss?.click();
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    await act(async () => {
      root.unmount();
    });
  });
});

describe("ErrorBoundary", () => {
  it("offers a Report on GitHub button when a child throws", async () => {
    const openExternal = vi.fn(async (_url: string) => {});
    installBridgeMock(openExternal);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    function Boom(): never {
      throw new Error("Render crash");
    }

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <ErrorBoundary label="Workspace">
          <Boom />
        </ErrorBoundary>,
      );
    });

    const reportBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Report on GitHub"),
    );
    expect(reportBtn).toBeDefined();

    await act(async () => {
      reportBtn?.click();
    });

    expect(openExternal).toHaveBeenCalledOnce();
    expect(openExternal.mock.calls[0]?.[0]).toContain("https://github.com/RosMengHeang/ZLI/issues/new?");
    expect(openExternal.mock.calls[0]?.[0]).toContain("Render+crash");

    await act(async () => {
      root.unmount();
    });
    consoleError.mockRestore();
  });
});
