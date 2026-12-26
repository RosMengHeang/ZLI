import { MachineIdentity } from "@zli-v2/contracts";
import { contextBridge, ipcRenderer, webUtils } from "electron";

import type { PreloadIpc } from "./mobile/dev/preloadIpc.js";
import { createAppApi, createMobileApi, createPreloadApi } from "./preloadApi.js";

declare const __ZLI_DEVICE_WINDOW__: boolean;

// Read once, before the page's code runs: the machine this page shows never changes, because switching
// machines reloads the page. A page that cannot tell is treated as this computer's, with the first epoch.
const identity = readIdentity();

function readIdentity(): MachineIdentity {
  try {
    return MachineIdentity.parse(ipcRenderer.sendSync("zli:machine:identity"));
  } catch {
    return {
      machineId: "local",
      epoch: 0,
      kind: "local",
      label: "This computer",
      platform: process.platform === "win32" ? "windows" : "posix",
    };
  }
}

const ipc: PreloadIpc = {
  // The epoch goes after the payload, so the main process drops requests from a page of another machine.
  invoke: (channel, payload) => ipcRenderer.invoke(channel, payload, identity.epoch),
  on: (channel, listener) => {
    const wrapped = (event: Electron.IpcRendererEvent, value: unknown) => listener(event, value);
    ipcRenderer.on(channel, wrapped);
    return () => ipcRenderer.removeListener(channel, wrapped);
  },
};

contextBridge.exposeInMainWorld(
  "zli",
  __ZLI_DEVICE_WINDOW__
    ? {
        app: createAppApi(ipc),
        machine: { current: () => identity },
        ...(identity.kind === "local" ? { mobile: createMobileApi(ipc) } : {}),
      }
    : {
        ...createPreloadApi(ipc, {
          testMode: process.env.ZLI_TEST_PROVIDER === "mock",
          machine: identity,
          frames: {
            // Synchronous, so the page can build a framed machine's bridge before the frame starts loading.
            identityOf: (machineId: string) => {
              const read = ipcRenderer.sendSync("zli:machineframe:identity", { machineId });
              return MachineIdentity.parse(read);
            },
          },
        }),
        // A file dropped from this computer has no meaning on a host, and its contents are never sent there.
        ...(identity.kind === "local" ? { pathForFile: (file: File) => webUtils.getPathForFile(file) } : {}),
      },
);
