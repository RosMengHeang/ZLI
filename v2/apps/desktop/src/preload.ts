import { MachineIdentity } from "@zli-v2/contracts";
import { contextBridge, ipcRenderer, webUtils } from "electron";

import { createPreloadApi } from "./preloadApi.js";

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

contextBridge.exposeInMainWorld("zli", {
  ...createPreloadApi(
    {
      // The epoch goes after the payload, so the main process drops requests from a page of another machine.
      invoke: (channel, payload) => ipcRenderer.invoke(channel, payload, identity.epoch),
      on: (channel, listener) => {
        const wrapped = (event: Electron.IpcRendererEvent, value: unknown) => listener(event, value);
        ipcRenderer.on(channel, wrapped);
        return () => ipcRenderer.removeListener(channel, wrapped);
      },
    },
    { testMode: process.env.ZLI_TEST_PROVIDER === "mock", machine: identity },
  ),
  // A file dropped from this computer has no meaning on a host, and its contents are never sent there.
  ...(identity.kind === "local" ? { pathForFile: (file: File) => webUtils.getPathForFile(file) } : {}),
});
