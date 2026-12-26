// @vitest-environment jsdom

import type { RemotePort } from "@zli-v2/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { MachineBridge } from "../runtime/bridge.js";
import { appUrl, MachineAppPane, resetMachineApp } from "./MachineAppPane.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
beforeEach(() => resetMachineApp());
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
});

function machineWith(ports: () => Promise<RemotePort[]>, kind = "ssh") {
  const preview = {
    ports: vi.fn(ports),
    open: vi.fn(async (_id: string, port: number) => ({ port, url: "http://127.0.0.1:50001/" })),
    show: vi.fn(async () => undefined),
    reload: vi.fn(async () => undefined),
    openExternal: vi.fn(async () => undefined),
  };
  const machine = {
    current: () => ({ machineId: "m1", kind, label: "build-box", platform: "linux" }),
    unsupported: { browser: "Not here." },
    preview,
  } as unknown as MachineBridge;
  return { machine, preview };
}

async function render(machine: MachineBridge, props: { covered?: boolean; openRequest?: never } = {}) {
  const container = document.createElement("div");
  document.body.append(container);
  root ??= createRoot(container);
  await act(async () => root?.render(<MachineAppPane machine={machine} covered={false} {...props} />));
}

const text = () => document.body.textContent ?? "";
const click = (name: string) =>
  act(async () => {
    const found = [...document.querySelectorAll("button")].find((item) =>
      [item.textContent?.trim(), item.getAttribute("aria-label")].includes(name),
    );
    if (!found) throw new Error(`No button ${name}`);
    found.click();
  });

describe("appUrl", () => {
  it("stays on the app", () => {
    const base = "http://127.0.0.1:50001/";
    expect(appUrl(base, "login?next=/a#top")).toBe("http://127.0.0.1:50001/login?next=/a");
    expect(appUrl(base, "//evil.example/")).toBeUndefined();
    expect(appUrl(base, "https://evil.example/")).toBeUndefined();
  });
});

describe("MachineAppPane", () => {
  it("lists the machine's apps, opens one, and closes its page when it goes away", async () => {
    const { machine, preview } = machineWith(async () => [{ port: 3000, process: "node" }]);
    await render(machine);
    expect(text()).toContain("node");
    await click("Open port 3000");
    expect(preview.open).toHaveBeenCalledWith("m1", 3000);
    expect(preview.show).toHaveBeenLastCalledWith(
      "m1",
      expect.objectContaining({ port: 3000, url: "http://127.0.0.1:50001/", visible: true }),
    );
    await render(machine, { covered: true });
    expect(preview.show).toHaveBeenLastCalledWith("m1", expect.objectContaining({ visible: false }));
    await click("Open in your browser");
    expect(preview.openExternal).toHaveBeenCalledWith("http://127.0.0.1:50001/");
    act(() => root?.unmount());
    root = undefined;
    expect(preview.show).toHaveBeenLastCalledWith("m1", undefined);

    // Another panel was shown in between: the app is still the one that was open.
    await render(machine);
    expect(preview.open).toHaveBeenCalledTimes(2);
  });

  it("says when nothing runs, and looks again", async () => {
    let apps: RemotePort[] = [];
    const { machine } = machineWith(async () => apps);
    await render(machine);
    expect(text()).toContain("No app is running on build-box");
    apps = [{ port: 8080 }];
    await click("Look again");
    expect(text()).toContain("8080");
  });

  it("shows why the list or an app did not open", async () => {
    const { machine, preview } = machineWith(async () => [{ port: 3000 }]);
    preview.ports.mockRejectedValueOnce(new Error("Connect to this machine first."));
    preview.open.mockRejectedValueOnce(new Error("Could not reach port 3000."));
    await render(machine);
    expect(text()).toContain("Connect to this machine first.");
    await click("Try again");
    await click("Open port 3000");
    expect(text()).toContain("Could not reach port 3000.");
    expect(preview.show).not.toHaveBeenCalled();
  });

  it("opens a dev server picked elsewhere at its own path", async () => {
    const { machine, preview } = machineWith(async () => []);
    await render(machine, {
      openRequest: { url: "http://localhost:5173/docs", worktreeId: "w", key: 1 } as never,
    });
    expect(preview.open).toHaveBeenCalledWith("m1", 5173);
    expect(preview.show).toHaveBeenLastCalledWith(
      "m1",
      expect.objectContaining({ url: "http://127.0.0.1:50001/docs" }),
    );
  });

  it("stays off for a paired computer", async () => {
    const { machine, preview } = machineWith(async () => [], "peer");
    await render(machine);
    expect(text()).toContain("Not here.");
    expect(preview.ports).not.toHaveBeenCalled();
  });
});
