import type { ClientControl, ServerControl, TunnelCloseReason } from "@zli-v2/remote-protocol";
import { requireNativeView, requireOptionalNativeModule } from "expo";
import type { ComponentType } from "react";
import type { ViewProps } from "react-native";

export type TunnelNativeOpenEvent = { streamId: string; host: string; port: number };
export type TunnelNativeDataEvent = { streamId: string; data: string };
export type TunnelNativeCloseEvent = { streamId: string };

export type PreviewTunnelNativeModule = {
  startListener(): Promise<{ port: number }>;
  stopListener(): Promise<void>;
  openResult(streamId: string, ok: boolean, error?: string): void;
  writeData(streamId: string, base64Data: string): void;
  closeStream(streamId: string): void;
  addListener(eventName: "onTunnelOpen", listener: (event: TunnelNativeOpenEvent) => void): { remove(): void };
  addListener(eventName: "onTunnelData", listener: (event: TunnelNativeDataEvent) => void): { remove(): void };
  addListener(eventName: "onTunnelClose", listener: (event: TunnelNativeCloseEvent) => void): { remove(): void };
};

export type TunnelWebViewProps = ViewProps & {
  url: string;
  socksPort: number;
  reloadKey?: number;
  navCommand?: { id: number; action: "back" | "forward" | "reload" };
  onNavigationStateChange?: (event: {
    nativeEvent: { url: string; title: string; canGoBack: boolean; canGoForward: boolean; loading: boolean };
  }) => void;
  onLoadError?: (event: { nativeEvent: { message: string; code?: number } }) => void;
};

let cachedModule: PreviewTunnelNativeModule | null | undefined;
let cachedView: ComponentType<TunnelWebViewProps> | null | undefined;

export function getPreviewTunnelModule(): PreviewTunnelNativeModule | null {
  if (cachedModule !== undefined) return cachedModule;
  try {
    cachedModule = requireOptionalNativeModule<PreviewTunnelNativeModule>("ZliPreviewTunnel") ?? null;
  } catch {
    cachedModule = null;
  }
  return cachedModule ?? null;
}

export function getTunnelWebView(): ComponentType<TunnelWebViewProps> | null {
  if (cachedView !== undefined) return cachedView;
  if (!getPreviewTunnelModule()) {
    cachedView = null;
    return null;
  }
  try {
    cachedView = requireNativeView<TunnelWebViewProps>("ZliPreviewTunnel");
  } catch {
    cachedView = null;
  }
  return cachedView ?? null;
}

/** True when a URL targets the host computer's loopback interface (including 0.0.0.0 / [::]). */
export function isLoopbackUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "[::1]" ||
      host === "::1" ||
      host === "0.0.0.0" ||
      host === "[::]" ||
      host === "::"
    );
  } catch {
    return false;
  }
}

/** Rewrites 0.0.0.0 and [::] to localhost so a tunneled preview never targets the phone's own interfaces. */
export function normalizeLoopbackUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.toLowerCase();
    if (host === "0.0.0.0" || host === "[::]" || host === "::") {
      parsed.hostname = "localhost";
      return parsed.toString();
    }
    return parsed.toString();
  } catch {
    return raw;
  }
}

export type TunnelTransport = {
  sendControl(message: ClientControl): boolean;
  subscribeControl(listener: (message: ServerControl) => void): () => void;
};

export type TunnelErrorInfo = {
  port: number;
  reason: TunnelCloseReason;
  message?: string;
};

/**
 * Bridges native SOCKS5 listener events from `zli-preview-tunnel` to the encrypted `gateway.tunnel.*`
 * channel on RemoteLink.
 */
export function attachPreviewTunnelBridge(options: {
  nativeModule: PreviewTunnelNativeModule;
  transport: TunnelTransport;
  onTunnelError?: (error: TunnelErrorInfo) => void;
}): () => void {
  const { nativeModule, transport, onTunnelError } = options;
  const streamPorts = new Map<string, number>();

  const subOpen = nativeModule.addListener("onTunnelOpen", ({ streamId, port }) => {
    streamPorts.set(streamId, port);
    const sent = transport.sendControl({ type: "gateway.tunnel.open", streamId, port });
    if (!sent) {
      streamPorts.delete(streamId);
      nativeModule.openResult(streamId, false, "Not connected to the desktop.");
    }
  });

  const subData = nativeModule.addListener("onTunnelData", ({ streamId, data }) => {
    transport.sendControl({ type: "gateway.tunnel.data", streamId, data });
  });

  const subClose = nativeModule.addListener("onTunnelClose", ({ streamId }) => {
    if (streamPorts.delete(streamId)) {
      transport.sendControl({ type: "gateway.tunnel.close", streamId });
    }
  });

  const unsubControl = transport.subscribeControl((message) => {
    switch (message.type) {
      case "gateway.tunnel.opened":
        nativeModule.openResult(message.streamId, true);
        return;
      case "gateway.tunnel.data":
        nativeModule.writeData(message.streamId, message.data);
        return;
      case "gateway.tunnel.closed": {
        const port = streamPorts.get(message.streamId);
        streamPorts.delete(message.streamId);
        nativeModule.closeStream(message.streamId);
        if (port !== undefined && message.reason && message.reason !== "eof") {
          onTunnelError?.({
            port,
            reason: message.reason,
            ...(message.message ? { message: message.message } : {}),
          });
        }
        return;
      }
      default:
        return;
    }
  });

  return () => {
    subOpen.remove();
    subData.remove();
    subClose.remove();
    unsubControl();
    for (const streamId of streamPorts.keys()) {
      transport.sendControl({ type: "gateway.tunnel.close", streamId });
    }
    streamPorts.clear();
  };
}
