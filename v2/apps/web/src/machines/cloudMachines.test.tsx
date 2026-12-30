// @vitest-environment jsdom

import type { MachineIdentity, MachineView } from "@zli-v2/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { MachineBridge, ZliBridge } from "../runtime/bridge.js";
import { RuntimeProvider } from "../runtime/RuntimeProvider.js";
import { MachinesSection } from "./MachinesSection.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  window.localStorage.clear();
});

async function flush(): Promise<void> {
  // The Add machine window loads on first use.
  await act(() => vi.dynamicImportSettled());
  await act(async () => {
    for (let turn = 0; turn < 12; turn++) await Promise.resolve();
  });
}

function makeBridge(view: MachineView, overrides: Partial<MachineBridge> = {}): ZliBridge {
  const identity: MachineIdentity = {
    machineId: "local",
    epoch: 0,
    kind: "local",
    label: "This PC",
    platform: "windows",
  };
  const machine: MachineBridge = {
    current: () => identity,
    view: async () => view,
    onView: () => () => undefined,
    add: vi.fn(async () => view),
    remove: vi.fn(async () => view),
    connect: vi.fn(async () => view),
    disconnect: vi.fn(async () => view),
    start: vi.fn(async () => view),
    stop: vi.fn(async () => view),
    switchTo: vi.fn(async () => view),
    scanHostKey: vi.fn(async () => ({ host: "devbox", hostName: "10.0.0.1", port: 22, keys: [] })),
    trustHostKey: vi.fn(async () => undefined),
    signIn: vi.fn(async () => view),
    discoverSshHosts: vi.fn(async () => [{ alias: "devbox", hostName: "10.0.0.1", user: "ubuntu" }]),
    cloud: {
      status: vi.fn(async (provider) => ({
        provider,
        configured: provider === "instabox" || provider === "boat",
        apiUrl: provider === "instabox" ? "https://api.instabox.sh" : "https://boat.dev/api/v1",
        keyHint: provider === "instabox" ? "ibk_••••" : "boat_••••",
        usage: { machines: 1, limit: 2, planName: "free" },
      })),
      saveKey: vi.fn(async (provider) => ({
        provider,
        configured: true,
        apiUrl: "https://api.instabox.sh",
        keyHint: "ibk_••••",
      })),
      clearKey: vi.fn(async (provider) => ({
        provider,
        configured: false,
        apiUrl: "https://api.instabox.sh",
      })),
      list: vi.fn(async (provider) => [
        {
          provider,
          remoteId: provider === "instabox" ? "m_box1" : "bx_boat1",
          name: provider === "instabox" ? "agent-box" : "boat-box",
          state: "paused" as const,
          specs: { vcpus: 4, memGiB: 8, diskGiB: 20 },
          autoPauseMinutes: 30,
        },
      ]),
      create: vi.fn(async (input) => {
        const remoteId = input.provider === "instabox" ? "m_new" : "bx_new";
        const machineId = `ssh:${input.provider}-${remoteId}` as const;
        return {
          sandbox: { provider: input.provider, remoteId, name: input.name ?? "new-box", state: "running" as const },
          connected: true,
          view: {
            ...view,
            machines: [
              ...view.machines,
              {
                machineId,
                kind: "ssh" as const,
                label: input.name ?? "new-box",
                host: `${input.provider}-${remoteId}`,
                cloud: { provider: input.provider, remoteId, state: "running" as const },
                link: "connected" as const,
                runtime: "running" as const,
              },
            ],
          },
        };
      }),
      resume: vi.fn(async (input) => ({
        sandbox: {
          provider: input.provider,
          remoteId: input.remoteId,
          name: input.label ?? "box",
          state: "running" as const,
        },
        connected: true,
        view,
      })),
      pause: vi.fn(async () => ({
        sandbox: { provider: "instabox" as const, remoteId: "m_box1", name: "agent-box", state: "paused" as const },
        view,
      })),
      stop: vi.fn(async () => ({
        sandbox: { provider: "instabox" as const, remoteId: "m_box1", name: "agent-box", state: "stopped" as const },
        view,
      })),
      delete: vi.fn(async () => view),
    },
    unsupported: {} as MachineBridge["unsupported"],
    ...overrides,
  };
  return {
    runtime: {
      dispatch: async () => ({ commandId: "c1", accepted: true }) as never,
      getProjection: async () => undefined,
      onProjection: () => () => undefined,
      attachTerminal: async () => undefined,
      onTerminal: () => () => undefined,
    },
    browser: {} as never,
    dialog: {} as never,
    openIn: {} as never,
    capture: {} as never,
    scratch: {} as never,
    app: {} as never,
    menu: {} as never,
    notifications: {} as never,
    mobileAccess: {
      getStatus: async () => ({ enabled: false, devices: [], pairing: undefined }) as never,
      setEnabled: async () => ({ enabled: true, devices: [], pairing: undefined }) as never,
      startPairing: async () => ({ enabled: true, devices: [], pairing: undefined }) as never,
      cancelPairing: async () => ({ enabled: true, devices: [], pairing: undefined }) as never,
      revoke: async () => ({ enabled: true, devices: [], pairing: undefined }) as never,
      setRelayEnabled: async () => ({}) as never,
      setRemoteTerminalInput: async () => ({}) as never,
      retryRelay: async () => ({}) as never,
      respondToPairing: async () => ({}) as never,
      onStatus: () => () => undefined,
    },
    machine,
  };
}

function mount(bridge: ZliBridge): HTMLDivElement {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root?.render(
      <RuntimeProvider bridge={bridge}>
        <MachinesSection />
      </RuntimeProvider>,
    );
  });
  return host;
}

const localView: MachineView = {
  activeMachineId: "local",
  epoch: 0,
  machines: [{ machineId: "local", kind: "local", label: "This PC", link: "connected", runtime: "running" }],
};

/** The button with exactly this text, or one that starts with it when it also holds a hint. */
function button(text: string): HTMLButtonElement | undefined {
  const all = [...document.querySelectorAll("button")];
  return (
    all.find((entry) => entry.textContent === text) ??
    all.find((entry) => entry.querySelector(".account-add-label")?.textContent === text)
  );
}

function labelled(label: string): HTMLButtonElement | null {
  return document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
}

async function pick(value: string): Promise<void> {
  act(() => document.querySelector<HTMLInputElement>(`input[type="radio"][value="${value}"]`)?.click());
  await flush();
}

describe("MachinesSection guided SSH & cloud setup", () => {
  it("offers ~/.ssh/config host chips, and creates a cloud sandbox and shows it", async () => {
    const view: MachineView = {
      activeMachineId: "local",
      epoch: 0,
      machines: [{ machineId: "local", kind: "local", label: "This PC", link: "connected", runtime: "running" }],
    };
    const bridge = makeBridge(view);
    mount(bridge);
    await flush();

    // Approved device pairing row is shown honestly on local machine
    expect(document.body.textContent).toContain("Phone access (LAN pairing)");

    // Open Add Machine dialog
    const addBtn = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Add a remote machine"),
    );
    expect(addBtn).toBeTruthy();
    act(() => addBtn?.click());
    await act(() => vi.dynamicImportSettled());

    // Discovered SSH host chip fills Server field
    const chip = [...document.querySelectorAll<HTMLButtonElement>("button.ssh-chip")].find(
      (b) => b.textContent === "devbox",
    );
    expect(chip).toBeTruthy();
    act(() => chip?.click());
    const serverInput = document.querySelector("input.input.is-mono") as HTMLInputElement | null;
    expect(serverInput?.value).toBe("devbox");

    await pick("cloud");

    // The sandboxes come first, with one button each.
    expect(document.body.textContent).toContain("agent-box");
    expect(document.body.textContent).toContain("4 vCPU, 8 GiB RAM");
    // Both services' sandboxes are in the one list.
    expect(document.body.textContent).toContain("boat-box");
    expect(document.querySelectorAll('[aria-label="Your sandboxes and servers"] > li')).toHaveLength(2);
    expect(button("Create on InstaBox")).toBeUndefined();
    act(() => button("Create machine")?.click());
    act(() => button("Create on InstaBox")?.click());
    await flush();
    expect(bridge.machine?.cloud?.create).toHaveBeenCalledWith({ provider: "instabox", consentConfirmed: true });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(bridge.machine?.connect).not.toHaveBeenCalled();
    expect(bridge.machine?.switchTo).toHaveBeenCalledWith("ssh:instabox-m_new");
  });

  it("keeps the dialog open with the reason when a sandbox does not open, and stays quiet after a no", async () => {
    const bridge = makeBridge(localView);
    const cloud = bridge.machine?.cloud;
    if (!cloud) throw new Error("expected cloud bridge");
    cloud.resume = vi.fn(async () => {
      throw new Error("The sandbox has neither curl nor wget to download Node.js with.");
    });
    mount(bridge);
    await flush();
    act(() => button("Add a remote machine")?.click());
    await flush();
    await pick("cloud");
    act(() => labelled("Open boat-box")?.click());
    await flush();
    expect(cloud.resume).toHaveBeenCalledWith({ provider: "boat", remoteId: "bx_boat1", label: "boat-box" });
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("neither curl nor wget");

    cloud.resume = vi.fn(async () => {
      throw new Error("Opening the sandbox was cancelled.");
    });
    act(() => labelled("Open boat-box")?.click());
    await flush();
    expect(document.querySelector('[role="alert"]')).toBeNull();
  });

  it("goes from a saved key straight to creating a machine on that service", async () => {
    const bridge = makeBridge(localView);
    const cloud = bridge.machine?.cloud;
    if (!cloud) throw new Error("expected cloud bridge");
    let saved = false;
    cloud.status = vi.fn(async (provider) => ({
      provider,
      configured: provider === "instabox" || (provider === "boat" && saved),
      apiUrl: "https://x.example",
    }));
    cloud.list = vi.fn(async () => []);
    cloud.saveKey = vi.fn(async (provider) => {
      saved = true;
      return { provider, configured: true, apiUrl: "https://x.example" };
    });
    mount(bridge);
    await flush();
    act(() => button("Cloud machines")?.click());
    await flush();
    act(() => button("API keys")?.click());
    act(() => labelled("Connect Boat.dev")?.click());
    const key = document.querySelector<HTMLInputElement>('input[type="password"]');
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(key, "boat_key");
      key?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => button("Connect Boat.dev")?.click());
    await flush();
    expect(document.body.textContent).toContain("Boat.dev is connected. Now create your first machine.");
    expect(button("Create on Boat.dev")).toBeTruthy();
  });

  it("goes back to the list with the reason when a new machine is made but does not connect", async () => {
    const bridge = makeBridge(localView);
    const cloud = bridge.machine?.cloud;
    if (!cloud) throw new Error("expected cloud bridge");
    cloud.create = vi.fn(async (input) => ({
      sandbox: { provider: input.provider, remoteId: "m_new", name: "new-box", state: "running" as const },
      view: localView,
      connected: false,
      problem: "new-box was created, but ZLI could not connect to it.",
    }));
    mount(bridge);
    await flush();
    act(() => button("Cloud machines")?.click());
    await flush();
    act(() => button("Create machine")?.click());
    act(() => button("Create on InstaBox")?.click());
    await flush();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("new-box was created");
    expect(button("Create on InstaBox")).toBeUndefined();
    expect(document.querySelector('[aria-label="Your sandboxes and servers"]')).toBeTruthy();
  });

  it("lists every sandbox, finds one by name, and keeps the rest when one service fails", async () => {
    const bridge = makeBridge(localView);
    const cloud = bridge.machine?.cloud;
    if (!cloud) throw new Error("expected cloud bridge");
    cloud.list = vi.fn(async (provider) => {
      if (provider === "boat") throw new Error("Could not reach Boat.dev.");
      return Array.from({ length: 30 }, (_, index) => ({
        provider,
        remoteId: `m_${index}`,
        name: `box-${index}`,
        state: "paused" as const,
      }));
    });
    mount(bridge);
    await flush();
    act(() => button("Cloud machines")?.click());
    await flush();
    const rows = () => document.querySelectorAll('[aria-label="Your sandboxes and servers"] > li');
    expect(rows()).toHaveLength(30);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Boat.dev: Could not reach Boat.dev.");

    const search = document.querySelector<HTMLInputElement>('input[type="search"]');
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(search, "box-29");
      search?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(rows()).toHaveLength(1);
  });

  it("starts with the services when none is connected, and shows how to get a key", async () => {
    const bridge = makeBridge(localView);
    const cloud = bridge.machine?.cloud;
    if (!cloud) throw new Error("expected cloud bridge");
    cloud.status = vi.fn(async (provider) => ({ provider, configured: false, apiUrl: "https://x.example" }));
    mount(bridge);
    await flush();
    act(() => button("Cloud machines")?.click());
    await flush();
    const services = [...document.querySelectorAll(".cloud-list > li")];
    expect(document.querySelectorAll('[aria-label="Sandboxes"] > li')).toHaveLength(13);
    expect(document.querySelectorAll('[aria-label="Cloud servers"] > li')).toHaveLength(4);
    // Every service has a logo of its own.
    const logos = services.map((row) => row.querySelector(".cloud-logo img")?.getAttribute("src"));
    expect(logos.every(Boolean)).toBe(true);
    expect(new Set(logos).size).toBe(17);
    // What a service costs is between the person and the service.
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toMatch(
      /\bfree\b|trial|\bplan\b|credit|\$|€|\/month/iu,
    );
    expect(cloud.list).not.toHaveBeenCalled();
    act(() => labelled("Connect exe.dev")?.click());
    expect(document.querySelector("pre")?.textContent).toContain("ssh exe.dev");
    expect(document.activeElement?.getAttribute("type")).toBe("password");

    // Escape closes this window only, even once focus has fallen back to the page.
    (document.activeElement as HTMLElement).blur();
    const shell = vi.fn();
    window.addEventListener("keydown", shell);
    act(() => {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    window.removeEventListener("keydown", shell);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(shell).not.toHaveBeenCalled();
  });

  it("does not offer to delete a server ZLI did not make", async () => {
    const bridge = makeBridge(localView);
    const cloud = bridge.machine?.cloud;
    if (!cloud) throw new Error("expected cloud bridge");
    cloud.status = vi.fn(async (provider) => ({ provider, configured: provider === "vultr", apiUrl: "" }));
    cloud.list = vi.fn(async (provider) => [
      { provider, remoteId: "a", name: "production", state: "stopped" as const, keep: true },
      { provider, remoteId: "b", name: "zli-box", state: "running" as const },
    ]);
    mount(bridge);
    await flush();
    act(() => button("Cloud machines")?.click());
    await flush();
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Off");
    expect(labelled("Actions for production")).toBeNull();
    act(() => labelled("Actions for zli-box")?.click());
    expect([...document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent)).toEqual(["Delete…"]);
  });

  it("opens a sleeping sandbox from Settings and never offers it a password or host key step", async () => {
    const entry = {
      machineId: "ssh:instabox-m_box1" as const,
      kind: "ssh" as const,
      label: "agent-box",
      host: "instabox-m_box1",
      address: "m_box1@ssh.instabox.sh:2222",
      cloud: { provider: "instabox" as const, remoteId: "m_box1", state: "paused" as const },
      link: "failed" as const,
      runtime: "unknown" as const,
      problem: { code: "auth-failed" as const, message: "The sandbox refused ZLI's sign-in." },
    };
    const bridge = makeBridge({ ...localView, machines: [...localView.machines, entry] });
    mount(bridge);
    await flush();
    expect(document.body.textContent).not.toContain("Setup status");
    act(() => document.querySelector<HTMLButtonElement>('[aria-label="Actions for agent-box"]')?.click());
    const items = [...document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent);
    expect(items).toEqual(["Open sandbox", "Delete sandbox…", "Remove from ZLI"]);
    act(() => button("Open")?.click());
    await flush();
    expect(bridge.machine?.cloud?.resume).toHaveBeenCalledWith({
      provider: "instabox",
      remoteId: "m_box1",
      label: "agent-box",
    });
    expect(bridge.machine?.switchTo).toHaveBeenCalledWith("ssh:instabox-m_box1");
  });

  it("stops ZLI on a connected sandbox, so opening it again starts the updated version", async () => {
    const entry = {
      machineId: "ssh:instabox-m_box1" as const,
      kind: "ssh" as const,
      label: "agent-box",
      host: "instabox-m_box1",
      cloud: { provider: "instabox" as const, remoteId: "m_box1", state: "running" as const },
      link: "connected" as const,
      runtime: "running" as const,
    };
    const bridge = makeBridge({ ...localView, machines: [...localView.machines, entry] });
    mount(bridge);
    await flush();
    act(() => labelled("Actions for agent-box")?.click());
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (one) => one.textContent === "Stop ZLI on sandbox…",
    );
    act(() => item?.click());
    await flush();
    expect(bridge.machine?.stop).toHaveBeenCalledWith("ssh:instabox-m_box1");
    expect(bridge.machine?.cloud?.stop).not.toHaveBeenCalled();
  });

  it("renders guided setup checklist for a remote machine needing host key check", async () => {
    const view: MachineView = {
      activeMachineId: "local",
      epoch: 0,
      machines: [
        { machineId: "local", kind: "local", label: "This PC", link: "connected", runtime: "running" },
        {
          machineId: "ssh:devbox",
          kind: "ssh",
          label: "devbox",
          host: "devbox",
          link: "failed",
          runtime: "unknown",
          problem: { code: "host-unknown", message: "Host key not in known_hosts." },
        },
      ],
    };
    const bridge = makeBridge(view);
    mount(bridge);
    await flush();

    expect(document.body.textContent).toContain("Setup status: devbox");
    const checkBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Check host key"));
    expect(checkBtn).toBeTruthy();
  });
});
