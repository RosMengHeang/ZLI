// @vitest-environment jsdom

import type { MachineChat, MachineChats as MachineChatsList, MachineSummary, MoveArrival } from "@zli-v2/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { MachineBridge } from "../../runtime/bridge.js";
import { MachineFrameView, useMachineFrames } from "./machineFrames.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const BOX = "ssh:box";
const machineOf = (machineId: string, label: string, patch: Partial<MachineSummary> = {}) =>
  ({ machineId, kind: "ssh", label, link: "connected", runtime: "running", ...patch }) as MachineSummary;
const local = machineOf("local", "Desk", { kind: "local" });

let root: Root;
let host: HTMLElement;
beforeEach(() => {
  localStorage.clear();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
});

function bridge(machines: MachineSummary[], chats: MachineChat[] = []) {
  const listeners = {
    chats: undefined as ((list: MachineChatsList) => void) | undefined,
    show: undefined as ((show: { machineId: string; arrival?: MoveArrival }) => void) | undefined,
    view: undefined as ((view: unknown) => void) | undefined,
  };
  const view = { activeMachineId: "local", epoch: 0, machines };
  const machine = {
    current: () => ({ machineId: "local", epoch: 0, kind: "local", label: "Desk", platform: "windows" }),
    view: async () => view,
    onView: (listener: (view: unknown) => void) => {
      listeners.view = listener;
      return () => undefined;
    },
    connect: vi.fn(async () => view),
    start: vi.fn(async () => view),
    frames: {
      bridge: vi.fn(() => ({ identity: {}, bridge: { made: true } })),
      release: vi.fn(),
      show: vi.fn(async () => view),
      chats: vi.fn(async () => chats),
      onChats: (listener: (list: MachineChatsList) => void) => {
        listeners.chats = listener;
        return () => undefined;
      },
      onShow: (listener: typeof listeners.show) => {
        listeners.show = listener;
        return () => undefined;
      },
    },
  };
  return { machine: machine as unknown as MachineBridge & typeof machine, listeners };
}
const button = (text: string) =>
  [...document.querySelectorAll("button")].find((entry) => entry.textContent?.includes(text));

describe("a machine in the main area", () => {
  function Shell({ machine, onShown }: { machine: MachineBridge; onShown(show?: MoveArrival["show"]): void }) {
    const frames = useMachineFrames(machine, onShown);
    return frames.framed ? (
      <MachineFrameView machine={machine} framed={frames.framed} frameRef={frames.frameRef} onBack={frames.back} />
    ) : null;
  }
  const open = async (made: ReturnType<typeof bridge>, onShown = vi.fn()) => {
    await act(async () => root.render(<Shell machine={made.machine} onShown={onShown} />));
    await act(async () => made.listeners.show?.({ machineId: BOX }));
    return onShown;
  };

  it("hands the page its bridge before it loads with no top bar, and keeps the page when going back", async () => {
    const made = bridge([local, machineOf(BOX, "Box")]);
    await open(made);
    const frame = host.querySelector("iframe");
    expect(frame?.getAttribute("src")).toContain("?machine=ssh%3Abox");
    expect(window.__zliFrames?.[BOX]).toEqual({ made: true });
    expect(host.querySelector(".machine-frame-bar")).toBeNull();
    expect(button("Back to this computer")).toBeUndefined();
    await act(async () => made.listeners.show?.({ machineId: "local" }));
    expect(host.querySelector("section")?.inert ?? host.querySelector("section")?.hasAttribute("inert")).toBe(true);
    expect(host.querySelector("iframe")).toBe(frame);
    act(() => root.unmount());
    root = createRoot(host);
    expect(made.machine.frames.release).toHaveBeenCalledWith(BOX);
    expect(window.__zliFrames?.[BOX]).toBeUndefined();
  });

  it("connects a machine that is away, and says why when it cannot", async () => {
    const made = bridge([local, machineOf(BOX, "Box", { link: "idle" })]);
    made.machine.connect.mockRejectedValue(new Error("Box did not answer."));
    await open(made);
    expect(made.machine.connect).toHaveBeenCalledWith(BOX);
    expect(host.querySelector("iframe")).toBeNull();
    expect(host.textContent).toContain("Box did not answer.");
    await act(async () => button("Try again")?.click());
    expect(made.machine.connect).toHaveBeenCalledTimes(2);
  });

  it("tells the window when it goes to a machine, and what to show on this computer", async () => {
    const made = bridge([local, machineOf(BOX, "Box")]);
    const onShown = await open(made);
    expect(onShown).toHaveBeenCalledWith();
    const show = { threadId: "chat-1" } as never;
    await act(async () =>
      made.listeners.show?.({ machineId: "local", arrival: { machineId: "local", show } as never }),
    );
    expect(onShown).toHaveBeenLastCalledWith(show);
    expect(host.querySelector(".machine-frame-view")?.classList.contains("is-away")).toBe(true);
  });
});
