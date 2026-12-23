import type { ClientControl, ServerControl } from "@zli-v2/remote-protocol";
import { describe, expect, it, vi } from "vitest";

vi.mock("expo", () => ({
  requireOptionalNativeModule: () => null,
  requireNativeView: () => null,
}));

import {
  attachPreviewTunnelBridge,
  isLoopbackUrl,
  normalizeLoopbackUrl,
  type PreviewTunnelNativeModule,
} from "./previewTunnel.js";

describe("previewTunnel helpers", () => {
  it("recognizes loopback URLs and rejects external origins", () => {
    expect(isLoopbackUrl("http://localhost:5173/app")).toBe(true);
    expect(isLoopbackUrl("http://127.0.0.1:3000")).toBe(true);
    expect(isLoopbackUrl("http://[::1]:8080/")).toBe(true);
    expect(isLoopbackUrl("http://0.0.0.0:5173/")).toBe(true);
    expect(isLoopbackUrl("https://example.com")).toBe(false);
    expect(isLoopbackUrl("not-a-url")).toBe(false);
  });

  it("rewrites 0.0.0.0 and [::] to localhost", () => {
    expect(normalizeLoopbackUrl("http://0.0.0.0:5173/demo?a=1")).toBe("http://localhost:5173/demo?a=1");
    expect(normalizeLoopbackUrl("http://[::]:3000/")).toBe("http://localhost:3000/");
    expect(normalizeLoopbackUrl("http://localhost:3000/")).toBe("http://localhost:3000/");
  });

  it("bridges native SOCKS events with gateway.tunnel.* control messages", () => {
    const nativeListeners: Record<string, Set<(e: unknown) => void>> = {
      onTunnelOpen: new Set(),
      onTunnelData: new Set(),
      onTunnelClose: new Set(),
    };
    const nativeModule: PreviewTunnelNativeModule = {
      startListener: vi.fn(async () => ({ port: 19999 })),
      stopListener: vi.fn(async () => undefined),
      openResult: vi.fn(),
      writeData: vi.fn(),
      closeStream: vi.fn(),
      addListener: (eventName, listener) => {
        nativeListeners[eventName]?.add(listener as (e: unknown) => void);
        return { remove: () => nativeListeners[eventName]?.delete(listener as (e: unknown) => void) };
      },
    };
    const sent: ClientControl[] = [];
    const controlListeners = new Set<(m: ServerControl) => void>();
    const errors: unknown[] = [];

    const detach = attachPreviewTunnelBridge({
      nativeModule,
      transport: {
        sendControl: (m) => {
          sent.push(m);
          return true;
        },
        subscribeControl: (l) => {
          controlListeners.add(l);
          return () => controlListeners.delete(l);
        },
      },
      onTunnelError: (e) => errors.push(e),
    });

    for (const l of nativeListeners.onTunnelOpen ?? []) l({ streamId: "s1", host: "localhost", port: 5173 });
    expect(sent).toContainEqual({ type: "gateway.tunnel.open", streamId: "s1", port: 5173 });

    for (const l of controlListeners) l({ type: "gateway.tunnel.opened", streamId: "s1" });
    expect(nativeModule.openResult).toHaveBeenCalledWith("s1", true);

    for (const l of controlListeners) l({ type: "gateway.tunnel.data", streamId: "s1", data: "aGVsbG8=" });
    expect(nativeModule.writeData).toHaveBeenCalledWith("s1", "aGVsbG8=");

    for (const l of controlListeners) {
      l({ type: "gateway.tunnel.closed", streamId: "s1", reason: "port-refused", message: "Nothing is listening" });
    }
    expect(nativeModule.closeStream).toHaveBeenCalledWith("s1");
    expect(errors).toContainEqual({ port: 5173, reason: "port-refused", message: "Nothing is listening" });

    detach();
  });
});
