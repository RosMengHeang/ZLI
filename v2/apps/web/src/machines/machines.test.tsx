// @vitest-environment jsdom

import type { MachineIdentity, MachineSummary, MachineView } from "@zli-v2/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { MachineBridge, ZliBridge } from "../runtime/bridge.js";
import { runtimeOnWindows } from "../runtime/machine.js";
import { installMachineStorage, machineStoragePrefix, namespacedStorage } from "../runtime/machineStorage.js";
import { MachineRow } from "./MachineSwitcher.js";
import { canShow, machineStatus } from "./machineStatus.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  window.localStorage.clear();
});

const remote = (patch: Partial<MachineSummary> = {}): MachineSummary => ({
  machineId: "ssh:devbox",
  kind: "ssh",
  label: "Devbox",
  host: "devbox",
  link: "connected",
  runtime: "running",
  ...patch,
});
const local: MachineSummary = {
  machineId: "local",
  kind: "local",
  label: "This computer",
  link: "connected",
  runtime: "running",
};

describe("machineStatus", () => {
  it("tells a dropped link from a stopped runtime", () => {
    expect(machineStatus(remote({ link: "disconnected" }))).toMatchObject({ text: "Disconnected", tone: "warning" });
    expect(machineStatus(remote({ link: "disconnected" })).detail).toMatch(/keep running/u);
    expect(machineStatus(remote({ link: "disconnected", runtime: "stopped" }))).toMatchObject({ text: "Stopped" });
  });

  it("names host key and sign-in problems", () => {
    const failed = (code: NonNullable<MachineSummary["problem"]>["code"]) =>
      machineStatus(remote({ link: "failed", runtime: "unknown", problem: { code, message: "m" } })).text;
    expect(failed("host-unknown")).toBe("Host key not trusted");
    expect(failed("host-key-changed")).toBe("Host key changed");
    expect(failed("auth-failed")).toBe("Sign-in failed");
    expect(failed("needs-node")).toBe("Needs Node.js 24");
    expect(failed("unsupported-host")).toBe("Host not supported");
    expect(failed("install-failed")).toBe("Install failed");
    expect(canShow(remote({ link: "idle" }))).toBe(false);
    expect(canShow(local)).toBe(true);
  });
});

describe("machine storage", () => {
  it("keeps a remote page's keys apart from this computer's, except shared appearance settings", () => {
    window.localStorage.setItem("zli.drafts", "local draft");
    window.localStorage.setItem("zli.settings.v1", '{"theme":"onyx"}');
    const scoped = namespacedStorage(window.localStorage, machineStoragePrefix("ssh:devbox"));
    expect(scoped.getItem("zli.drafts")).toBeNull();
    expect(scoped.getItem("zli.settings.v1")).toBe('{"theme":"onyx"}');
    scoped.setItem("zli.drafts", "host draft");
    expect(window.localStorage.getItem("zli.drafts")).toBe("local draft");
    expect(scoped.getItem("zli.drafts")).toBe("host draft");
    expect(scoped.length).toBe(2);
    scoped.clear();
    expect(scoped.getItem("zli.drafts")).toBeNull();
    expect(window.localStorage.getItem("zli.drafts")).toBe("local draft");
    expect(window.localStorage.getItem("zli.settings.v1")).toBe('{"theme":"onyx"}');
  });

  it("replaces the page's storage only for a remote page", () => {
    const target = { localStorage: window.localStorage, sessionStorage: window.sessionStorage } as unknown as Window &
      typeof globalThis;
    installMachineStorage(target);
    expect(target.localStorage).toBe(window.localStorage);
    Object.assign(target, { zli: { machine: { current: () => ({ machineId: "ssh:devbox", kind: "ssh" }) } } });
    installMachineStorage(target);
    target.localStorage.setItem("zli.sidebar.unread", "host");
    expect(window.localStorage.getItem("zli.sidebar.unread")).toBeNull();
    expect(window.localStorage.getItem("zli.machine:ssh:devbox:zli.sidebar.unread")).toBe("host");
  });
});

describe("runtimeOnWindows", () => {
  it("follows the machine shown, not this computer", () => {
    const bridge = (platform: "windows" | "posix") =>
      ({ machine: { current: () => ({ platform }) } }) as unknown as ZliBridge;
    expect(runtimeOnWindows(bridge("posix"))).toBe(false);
    expect(runtimeOnWindows(bridge("windows"))).toBe(true);
  });
});

function fakeMachine(identity: MachineIdentity, machines: MachineSummary[]) {
  const view: MachineView = { activeMachineId: identity.machineId, epoch: identity.epoch, machines };
  const bridge = {
    current: () => identity,
    view: vi.fn(async () => view),
    onView: () => () => undefined,
    add: vi.fn(async () => view),
    remove: vi.fn(async () => view),
    connect: vi.fn(async () => view),
    disconnect: vi.fn(async () => view),
    start: vi.fn(async () => view),
    stop: vi.fn(async () => view),
    switchTo: vi.fn(async () => view),
    scanHostKey: vi.fn(),
    trustHostKey: vi.fn(),
    signIn: vi.fn(async () => view),
    unsupported: {},
  } as unknown as MachineBridge & Record<string, ReturnType<typeof vi.fn>>;
  return bridge;
}

async function render(machine: MachineBridge) {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(<MachineRow machine={machine} onError={() => undefined} />);
  });
  return host;
}

describe("MachineRow", () => {
  it("labels this computer and switches to a connected host from the menu", async () => {
    const machine = fakeMachine(
      { machineId: "local", epoch: 0, kind: "local", label: "This computer", platform: "windows" },
      [local, remote()],
    );
    const host = await render(machine);
    expect(host.querySelector(".machine-row-name")?.textContent).toBe("This computer");
    expect(host.querySelector(".env-card-kind")?.textContent).toBe("Local");
    const button = host.querySelector<HTMLButtonElement>(".machine-row-menu");
    await act(async () => button?.click());
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"], [role="menuitem"]')].find(
      (element) => element.textContent?.includes("Devbox"),
    );
    await act(async () => item?.click());
    expect(machine.switchTo).toHaveBeenCalledWith("ssh:devbox");
  });

  it("shows a disconnected host as such, with Reconnect, and a stopped one with Start", async () => {
    const identity: MachineIdentity = {
      machineId: "ssh:devbox",
      epoch: 1,
      kind: "ssh",
      label: "Devbox",
      platform: "posix",
    };
    const dropped = fakeMachine(identity, [local, remote({ link: "disconnected" })]);
    let host = await render(dropped);
    expect(host.textContent).toContain("Disconnected");
    const reconnect = [...host.querySelectorAll("button")].find((button) => button.textContent === "Reconnect");
    await act(async () => reconnect?.click());
    expect(dropped.connect).toHaveBeenCalledWith("ssh:devbox");
    act(() => root?.unmount());

    const stopped = fakeMachine(identity, [local, remote({ link: "disconnected", runtime: "stopped" })]);
    host = await render(stopped);
    expect(host.textContent).toContain("Stopped");
    expect([...host.querySelectorAll("button")].some((button) => button.textContent === "Start on host")).toBe(true);
  });

  it("offers to add a machine from the menu when only this computer is there", async () => {
    const machine = fakeMachine(
      { machineId: "local", epoch: 0, kind: "local", label: "This computer", platform: "windows" },
      [local],
    );
    const host = await render(machine);
    expect([...host.querySelectorAll("button")].some((button) => button.textContent === "Add machine")).toBe(false);
    await act(async () => host.querySelector<HTMLButtonElement>(".machine-row-menu")?.click());
    const add = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((element) =>
      element.textContent?.includes("Add a remote machine"),
    );
    await act(async () => add?.click());
    await act(() => vi.dynamicImportSettled());
    expect(document.body.textContent).toContain("Add a remote machine");
  });

  it("explains how to turn on password sign-in when the server refuses the password", async () => {
    const machine = fakeMachine(
      { machineId: "local", epoch: 0, kind: "local", label: "This computer", platform: "windows" },
      [
        local,
        remote({
          address: "root@203.0.113.5",
          link: "failed",
          runtime: "unknown",
          problem: { code: "auth-failed", message: "m" },
        }),
      ],
    );
    vi.mocked(machine.signIn).mockRejectedValue(
      new Error("Error invoking remote method 'zli:machine:sign-in': Error: The host did not accept that password."),
    );
    const host = await render(machine);
    await act(async () => host.querySelector<HTMLButtonElement>(".machine-row-menu")?.click());
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((element) =>
      element.textContent?.includes("Sign in with password"),
    );
    await act(async () => item?.click());
    const input = document.querySelector<HTMLInputElement>('input[type="password"]');
    expect(input).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, "secret");
      input?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => input?.form?.requestSubmit());
    expect(machine.signIn).toHaveBeenCalledWith("ssh:devbox", "secret");
    const alert = document.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe("The host did not accept that password.");
    expect(document.body.textContent).toContain("password sign-in turned off");
    expect(document.body.textContent).toContain("PermitRootLogin");
  });
});
