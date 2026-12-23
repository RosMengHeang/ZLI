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
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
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
        configured: true,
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

describe("MachinesSection guided SSH & cloud setup", () => {
  it("offers ~/.ssh/config host chips and consent-gated InstaBox cloud create and connect", async () => {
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

    // Switch to InstaBox cloud tab
    const instaboxRadio = [...document.querySelectorAll('input[type="radio"]')].find(
      (input) => (input as HTMLInputElement).value === "instabox",
    ) as HTMLInputElement | undefined;
    expect(instaboxRadio).toBeTruthy();
    act(() => instaboxRadio?.click());
    await flush();

    // Shows accurate documented free plan limits and existing paused sandbox
    expect(document.body.textContent).toContain("4 vCPU, 8 GiB RAM, 20 GiB /data disk");
    expect(document.body.textContent).toContain("agent-box");

    // Create button is disabled until provisioning consent is checked
    const createBtn = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Create and connect"),
    ) as HTMLButtonElement | undefined;
    expect(createBtn?.disabled).toBe(true);
    const consentCheckbox = document.querySelector('.cloud-consent input[type="checkbox"]') as HTMLInputElement | null;
    expect(consentCheckbox).toBeTruthy();
    act(() => consentCheckbox?.click());
    expect(createBtn?.disabled).toBe(false);

    // Submitting Create and connect calls cloud.create and closes dialog once connected without double-connecting
    act(() => createBtn?.click());
    await flush();
    expect(bridge.machine?.cloud?.create).toHaveBeenCalledWith({
      provider: "instabox",
      consentConfirmed: true,
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(bridge.machine?.connect).not.toHaveBeenCalled();
  });

  it("connects via machine.connect when cloud.create returns an unconnected machine", async () => {
    const view: MachineView = {
      activeMachineId: "local",
      epoch: 0,
      machines: [{ machineId: "local", kind: "local", label: "This PC", link: "connected", runtime: "running" }],
    };
    const bridge = makeBridge(view);
    const cloud = bridge.machine?.cloud;
    if (!cloud) throw new Error("expected cloud bridge");
    cloud.create = vi.fn(async () => ({
      sandbox: { provider: "boat" as const, remoteId: "bx_99", name: "boat-dev", state: "running" as const },
      view: {
        ...view,
        machines: [
          ...view.machines,
          {
            machineId: "ssh:boat-bx_99" as const,
            kind: "ssh" as const,
            label: "boat-dev",
            host: "boat-bx_99",
            cloud: { provider: "boat" as const, remoteId: "bx_99", state: "running" as const },
            link: "idle" as const,
            runtime: "unknown" as const,
          },
        ],
      },
    }));

    mount(bridge);
    await flush();

    const addBtn = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Add a remote machine"),
    );
    act(() => addBtn?.click());
    await act(() => vi.dynamicImportSettled());

    const boatRadio = [...document.querySelectorAll('input[type="radio"]')].find(
      (input) => (input as HTMLInputElement).value === "boat",
    ) as HTMLInputElement | undefined;
    act(() => boatRadio?.click());
    await flush();

    const consentCheckbox = document.querySelector('.cloud-consent input[type="checkbox"]') as HTMLInputElement | null;
    act(() => consentCheckbox?.click());
    const createBtn = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Create and connect"),
    ) as HTMLButtonElement | undefined;
    act(() => createBtn?.click());
    await flush();

    expect(cloud.create).toHaveBeenCalledWith({ provider: "boat", consentConfirmed: true });
    expect(bridge.machine?.connect).toHaveBeenCalledWith("ssh:boat-bx_99");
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
