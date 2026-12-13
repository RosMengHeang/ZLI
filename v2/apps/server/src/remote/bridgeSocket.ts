import { WebSocket } from "ws";

import type { BridgeSocket } from "./RemoteBridge.js";

/** The bridge's connection to the runtime on the host's loopback address. */
export function openBridgeSocket(url: string): BridgeSocket {
  const socket = new WebSocket(url, { perMessageDeflate: false });
  return {
    send: (data) => socket.send(data),
    close: () => socket.close(),
    onMessage: (listener) => socket.on("message", (data) => listener(data.toString())),
    onClose: (listener) => {
      socket.on("close", listener);
      socket.on("error", listener);
    },
    onOpen: (listener) => socket.on("open", listener),
  };
}
