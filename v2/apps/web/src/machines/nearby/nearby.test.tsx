// @vitest-environment jsdom

import type { NearbyComputer } from "@zli-v2/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { JoinRequestNotice, NearbyComputers } from "./NearbyComputers.js";
import { type AskApi, askApi } from "./nearby.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const laptop: NearbyComputer = { key: "k1", name: "Laptop", platform: "macos", hosts: ["192.168.1.7"], port: 4000 };

let root: Root;
beforeEach(() => {
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
});

function fake(found: NearbyComputer[]) {
  let tell: (event: unknown) => void = () => undefined;
  let settle: { resolve(value: unknown): void; reject(error: Error): void } | undefined;
  const peer = {
    nearby: vi.fn(async () => found),
    ask: vi.fn(() => new Promise((resolve, reject) => (settle = { resolve, reject }))),
    answerCode: vi.fn(async () => undefined),
    onJoinState: (listener: typeof tell) => {
      tell = listener;
      return () => undefined;
    },
    hostStatus: vi.fn(async () => ({ pending: [{ requestId: "r1", peerName: "Desk", code: "123456" }] })),
    onHostStatus: () => () => undefined,
  };
  return {
    peer,
    api: peer as unknown as AskApi,
    code: () => act(async () => tell({ state: "code", code: "123456" })),
    connect: () => act(async () => settle?.resolve({ machineId: "peer:1" })),
    refuse: (message: string) => act(async () => settle?.reject(new Error(message))),
  };
}
const show = (node: ReactNode) => act(async () => root.render(node));
const press = (name: string) =>
  act(async () => {
    const found = [...document.querySelectorAll("button")].find((entry) => entry.textContent?.trim() === name);
    if (!found) throw new Error(`No "${name}" in ${document.body.textContent}`);
    found.click();
  });
const dialog = () => document.querySelector('[role="dialog"]');

describe("Computers on this network", () => {
  it("says how to be found when there is none, and leaves out ones already added", async () => {
    await show(<NearbyComputers peer={fake([]).api} />);
    expect(document.body.textContent).toContain("turn on Share this computer");
    act(() => root.unmount());
    root = createRoot(document.body.appendChild(document.createElement("div")));
    await show(<NearbyComputers peer={fake([{ ...laptop, machineId: "peer:1" as never }]).api} />);
    expect(document.body.textContent).toContain("already in your list");
  });

  it("asks, shows the code, and connects once the codes match", async () => {
    const made = fake([laptop]);
    await show(<NearbyComputers peer={made.api} />);
    await press("Connect");
    expect(made.peer.ask).toHaveBeenCalledWith("k1");
    await made.code();
    expect(dialog()?.textContent).toContain("123456");
    await press("The codes match");
    expect(made.peer.answerCode).toHaveBeenCalledWith(true);
    await made.connect();
    expect(dialog()).toBeNull();
  });

  it("stops when the codes differ, and says why a request was refused", async () => {
    const made = fake([laptop]);
    await show(<NearbyComputers peer={made.api} />);
    await press("Connect");
    await made.code();
    await press("They differ");
    expect(made.peer.answerCode).toHaveBeenCalledWith(false);
    expect(dialog()).toBeNull();
    await press("Connect");
    await made.refuse("Laptop did not allow it.");
    expect(dialog()?.textContent).toContain("Laptop did not allow it.");
    await press("Ask again");
    expect(made.peer.ask).toHaveBeenCalledTimes(3);
  });

  it("is left out on an older desktop app", () => {
    expect(askApi({ join: vi.fn() } as never)).toBeUndefined();
  });

  it("tells the person at the other computer who asks", async () => {
    await show(<JoinRequestNotice peer={fake([]).api} />);
    expect(document.body.textContent).toContain("Desk asks to connect to this computer. Its code is 123 456.");
  });
});
