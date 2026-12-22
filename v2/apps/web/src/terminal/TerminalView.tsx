import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebglAddon } from "@xterm/addon-webgl";
import { type ITheme, Terminal } from "@xterm/xterm";
import { useEffect, useRef } from "react";
import "@xterm/xterm/css/xterm.css";

import type { RpcResponse } from "@zli-v2/contracts";
import type { FileLinks } from "../files/FileIndex.js";
import { getBridge, type ZliBridge } from "../runtime/bridge.js";
import { useAppSettings } from "../settings/appSettings.js";
import { useActiveTheme } from "../theme/applyTheme.js";
import { fontStack } from "../theme/typography.js";
import { extendScreenBackground } from "./screenBackground.js";
import { registerTerminalModes } from "./terminalModes.js";

type Props = {
  bridge: ZliBridge;
  terminalId: string;
  running: boolean;
  send(command: Record<string, unknown>): Promise<RpcResponse | undefined>;
  label?: string;
  className?: string;
  autoFocus?: boolean;
  onFocus?(): void;
  /** Makes file paths in the output open with Ctrl+click. */
  fileLinks?: FileLinks | undefined;
};

const RESIZE_DEBOUNCE_MS = 80;
const ATTACH_ATTEMPTS = 30;

export function TerminalView({
  bridge,
  terminalId,
  running,
  send,
  label = "Terminal output",
  className = "terminal-output",
  autoFocus = true,
  onFocus,
  fileLinks,
}: Props) {
  // The background matches --zli-terminal so output sits on its tile without a seam.
  const terminalTheme: ITheme = useActiveTheme().terminal;
  const themeRef = useRef(terminalTheme);
  themeRef.current = terminalTheme;
  // The code font and the terminal size from Settings > Appearance. A change applies to open terminals too.
  const typography = useAppSettings().typography;
  const font = fontStack(typography.mono, "mono");
  const fontSize = typography.terminalSize;
  const fontRef = useRef({ font, fontSize });
  fontRef.current = { font, fontSize };
  /** Measures the cells again and tells the shell its new size; set while the terminal is open. */
  const refitRef = useRef<(() => void) | undefined>(undefined);
  const fileLinksRef = useRef(fileLinks);
  fileLinksRef.current = fileLinks;
  const autoFocusRef = useRef(autoFocus);
  const onFocusRef = useRef(onFocus);
  onFocusRef.current = onFocus;
  const hostRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | undefined>(undefined);
  const sendRef = useRef(send);
  const runningRef = useRef(running);
  sendRef.current = send;
  runningRef.current = running;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const terminal = new Terminal({
      fontFamily: fontRef.current.font,
      fontSize: fontRef.current.fontSize,
      lineHeight: 1.15,
      scrollback: 5_000,
      cursorBlink: false,
      theme: themeRef.current,
      // The Unicode 11 width tables need the proposed unicode API.
      allowProposedApi: true,
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    // Agent TUIs measure emoji and symbols with Unicode 11+ widths; xterm's default
    // Unicode 6 tables count them as one column, which shifts borders and wraps lines.
    terminal.loadAddon(new Unicode11Addon());
    terminal.unicode.activeVersion = "11";
    terminal.open(host);
    terminalRef.current = terminal;
    const backgroundExtension = extendScreenBackground(terminal, host, themeRef.current);
    const linkProvider = terminal.registerLinkProvider({
      provideLinks(lineNumber, callback) {
        const links = fileLinksRef.current;
        const line = links ? terminal.buffer.active.getLine(lineNumber - 1)?.translateToString(true) : undefined;
        if (!links || !line) {
          callback(undefined);
          return;
        }
        links.touch();
        const found = links.find(line);
        callback(
          found.length === 0
            ? undefined
            : found.map((reference) => ({
                text: line.slice(reference.start, reference.end),
                range: { start: { x: reference.start + 1, y: lineNumber }, end: { x: reference.end, y: lineNumber } },
                decorations: { underline: true, pointerCursor: true },
                // A plain click focuses the terminal or selects text, so opening needs the modifier.
                activate: (event) => {
                  if (event.ctrlKey || event.metaKey) fileLinksRef.current?.open(reference.location);
                },
                hover: () => {
                  host.title = `Ctrl+click to open ${reference.location.path}`;
                },
                leave: () => {
                  host.title = "";
                },
              })),
        );
      },
    });
    let active = true;
    // Snapshots and chunks are broadcast to every pane, including ones answering another caller's
    // attach, so output is only drawn when it continues exactly from the last drawn sequence.
    let synced = false;
    let lastSequence = 0;
    // Leading-edge + frame-batched writes: interactive keystrokes paint with zero delay, while
    // bursty PTY output arriving within the same frame coalesces into a single xterm write.
    // While hidden (e.g. minimized to tray) or past 256 KB, flush immediately so memory stays bounded.
    const MAX_PENDING_WRITE_BYTES = 256 * 1024;
    let pendingWrites: Uint8Array[] = [];
    let pendingWriteBytes = 0;
    let writeFrame: number | undefined;
    const clearPendingWrites = () => {
      pendingWrites = [];
      pendingWriteBytes = 0;
    };
    const flushWrites = () => {
      if (writeFrame !== undefined) {
        cancelAnimationFrame(writeFrame);
        writeFrame = undefined;
      }
      if (pendingWrites.length === 0) return;
      const merged = pendingWrites.length === 1 ? pendingWrites[0] : concatBytes(pendingWrites);
      clearPendingWrites();
      if (merged) terminal.write(merged);
    };
    const scheduleWriteFrame = () => {
      writeFrame = requestAnimationFrame(() => {
        writeFrame = undefined;
        if (!active) {
          clearPendingWrites();
          return;
        }
        if (pendingWrites.length > 0) {
          const merged = pendingWrites.length === 1 ? pendingWrites[0] : concatBytes(pendingWrites);
          clearPendingWrites();
          if (merged) terminal.write(merged);
          scheduleWriteFrame();
        }
      });
    };
    const queueWrite = (bytes: Uint8Array) => {
      if (bytes.length === 0) return;
      if (typeof requestAnimationFrame !== "function" || (typeof document !== "undefined" && document.hidden)) {
        flushWrites();
        terminal.write(bytes);
        return;
      }
      if (writeFrame === undefined) {
        terminal.write(bytes);
        scheduleWriteFrame();
        return;
      }
      pendingWrites.push(bytes);
      pendingWriteBytes += bytes.length;
      if (pendingWriteBytes >= MAX_PENDING_WRITE_BYTES) flushWrites();
    };
    const unregisterModes = registerTerminalModes(terminalId, {
      synced: () => synced,
      bracketedPaste: () => terminal.modes.bracketedPasteMode,
      flush: () => {
        flushWrites();
        return new Promise<void>((resolve) => terminal.write("", resolve));
      },
    });

    let replaying = false;
    // Attaching to a terminal that ended reports the exit each time, and an attach can be asked for twice.
    let exitShown = false;
    const attach = () => {
      synced = false;
      if (replaying) return;
      replaying = true;
      void (async () => {
        for (let attempt = 0; attempt < ATTACH_ATTEMPTS && active && !synced; attempt += 1) {
          try {
            await bridge.runtime.attachTerminal(terminalId, lastSequence);
          } catch {
            // The terminal can still be starting or the runtime can be reconnecting.
          }
          if (synced) break;
          await new Promise<void>((resolve) => setTimeout(resolve, Math.min(1_000, 100 * 2 ** attempt)));
        }
        replaying = false;
      })();
    };
    const unsubscribe = bridge.runtime.onTerminal((message) => {
      if (!active) return;
      if (message.kind === "snapshot") {
        const snapshot = message.snapshot;
        if (snapshot.terminalId !== terminalId) return;
        if (snapshot.nextSequence < lastSequence) {
          // A restarted runtime numbers its replayed history from scratch, so draw it again in full.
          clearPendingWrites();
          if (writeFrame !== undefined) {
            cancelAnimationFrame(writeFrame);
            writeFrame = undefined;
          }
          terminal.reset();
          lastSequence = 0;
          exitShown = false;
          attach();
          return;
        }
        const fresh = snapshot.chunks.filter((chunk) => chunk.sequence > lastSequence);
        const firstFresh = fresh[0]?.sequence ?? snapshot.nextSequence + 1;
        if (!snapshot.truncated && snapshot.nextSequence > lastSequence && firstFresh > lastSequence + 1) {
          attach();
          return;
        }
        if (fresh.length > 0) {
          flushWrites();
          terminal.write(concatBytes(fresh.map((chunk) => decodeBase64(chunk.bytesBase64))));
        }
        lastSequence = Math.max(lastSequence, snapshot.nextSequence);
        synced = true;
        return;
      }
      const stream = message.message;
      const streamTerminalId = stream.kind === "chunk" ? stream.chunk.terminalId : stream.terminalId;
      if (streamTerminalId !== terminalId) return;
      if (stream.kind === "chunk") {
        if (!synced || stream.chunk.sequence <= lastSequence) return;
        if (stream.chunk.sequence > lastSequence + 1) {
          attach();
          return;
        }
        queueWrite(decodeBase64(stream.chunk.bytesBase64));
        lastSequence = stream.chunk.sequence;
      } else if (stream.kind === "snapshot_required") {
        attach();
      } else if (!exitShown) {
        exitShown = true;
        flushWrites();
        terminal.write(`\r\n\x1b[90m[process exited with code ${stream.code}]\x1b[0m\r\n`);
      }
    });

    const dataSubscription = terminal.onData((data) => {
      if (!runningRef.current) return;
      void sendRef.current({ type: "terminal.write", terminalId, data });
    });

    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    const syncSize = () => {
      if (!active) return;
      try {
        fit.fit();
      } catch {
        // The host can be detached or zero-sized while the panel is collapsing.
        return;
      }
      if (!runningRef.current) return;
      void sendRef.current({ type: "terminal.resize", terminalId, cols: terminal.cols, rows: terminal.rows });
    };
    const scheduleResize = () => {
      if (resizeTimer !== undefined) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(syncSize, RESIZE_DEBOUNCE_MS);
    };
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(scheduleResize);
    observer?.observe(host);
    // A restored terminal can receive output long before its tab is first shown.
    const visibility =
      typeof IntersectionObserver === "undefined"
        ? undefined
        : new IntersectionObserver((entries, observer) => {
            if (!active || !entries.some((entry) => entry.isIntersecting)) return;
            observer.disconnect();
            loadWebglRenderer(terminal, scheduleResize);
            scheduleResize();
          });
    if (visibility) visibility.observe(host);
    else loadWebglRenderer(terminal, scheduleResize);
    try {
      fit.fit();
    } catch {
      // Sizing is retried by the resize observer once the host has layout.
    }
    remeasureWhenFontLoads(terminal, fontRef.current, () => (active ? fontRef.current : undefined), scheduleResize);
    refitRef.current = scheduleResize;
    if (autoFocusRef.current) terminal.focus();
    const focusSubscription = terminal.textarea
      ? (() => {
          const textarea = terminal.textarea;
          const listener = () => onFocusRef.current?.();
          textarea.addEventListener("focus", listener);
          return () => textarea.removeEventListener("focus", listener);
        })()
      : undefined;

    attach();

    return () => {
      active = false;
      clearPendingWrites();
      if (writeFrame !== undefined) {
        cancelAnimationFrame(writeFrame);
        writeFrame = undefined;
      }
      if (resizeTimer !== undefined) clearTimeout(resizeTimer);
      observer?.disconnect();
      visibility?.disconnect();
      dataSubscription.dispose();
      linkProvider.dispose();
      backgroundExtension.dispose();
      focusSubscription?.();
      unregisterModes();
      unsubscribe();
      terminalRef.current = undefined;
      refitRef.current = undefined;
      disposeAfterPendingSync(terminal);
    };
  }, [bridge, terminalId]);

  useEffect(() => {
    const terminal = terminalRef.current;
    if (!running || !terminal) return;
    void sendRef.current({ type: "terminal.resize", terminalId, cols: terminal.cols, rows: terminal.rows });
  }, [running, terminalId]);

  useEffect(() => {
    const terminal = terminalRef.current;
    if (terminal) terminal.options.theme = terminalTheme;
  }, [terminalTheme]);

  // A new font or size from Settings reaches an open terminal: xterm measures its cells again and the shell
  // learns the new number of columns and rows.
  useEffect(() => {
    const terminal = terminalRef.current;
    if (!terminal) return;
    if (terminal.options.fontFamily === font && terminal.options.fontSize === fontSize) return;
    terminal.options.fontFamily = font;
    terminal.options.fontSize = fontSize;
    refitRef.current?.();
    remeasureWhenFontLoads(
      terminal,
      { font, fontSize },
      () => (terminalRef.current === terminal ? fontRef.current : undefined),
      () => refitRef.current?.(),
    );
  }, [font, fontSize]);

  return (
    <div
      className={className}
      role="log"
      aria-label={label}
      ref={hostRef}
      onMouseDown={() => terminalRef.current?.focus()}
      onDragOver={(event) => {
        if ([...event.dataTransfer.types].includes("Files")) event.preventDefault();
      }}
      onDrop={(event) => {
        const pathForFile = getBridge()?.pathForFile;
        const paths = [...event.dataTransfer.files].map((file) => pathForFile?.(file)).filter(Boolean);
        if (paths.length === 0) return;
        event.preventDefault();
        // Typed like a terminal emulator does: shell-quoted, space-separated, as a paste.
        terminalRef.current?.paste(`${paths.map((path) => `'${path?.replaceAll("'", "'\\''")}'`).join(" ")} `);
        terminalRef.current?.focus();
      }}
    />
  );
}

/**
 * The WebGL renderer draws box-drawing, block, and Powerline characters as shapes that fill the cell,
 * so agent logos and borders join up even with the extra line height. The DOM renderer draws them
 * with the font, which leaves seams between rows, so the line height drops to 1 when it is in use.
 * WebGL is unavailable on some machines, and the browser drops the oldest contexts when too many
 * panes are open; both cases fall back to the DOM renderer.
 */
function loadWebglRenderer(terminal: Terminal, onFallback: () => void): void {
  const switchToDomRenderer = () => {
    terminal.options.lineHeight = 1;
    onFallback();
  };
  try {
    const webgl = new WebglAddon();
    webgl.onContextLoss(() => {
      webgl.dispose();
      switchToDomRenderer();
    });
    terminal.loadAddon(webgl);
  } catch {
    switchToDomRenderer();
  }
}

/**
 * xterm's viewport syncs its scroll area on a timer after open() and on the next frame after reset(),
 * and that sync throws once the terminal is disposed. A pane closed right after opening (the drawer
 * toggling, or React mounting effects twice in development) would hit it, so the terminal leaves the
 * page now and is disposed after those callbacks have run.
 */
function disposeAfterPendingSync(terminal: Terminal): void {
  terminal.element?.remove();
  if (typeof requestAnimationFrame !== "function") {
    setTimeout(() => terminal.dispose());
    return;
  }
  requestAnimationFrame(() => setTimeout(() => terminal.dispose()));
}

/**
 * xterm measures its cell size once, when it opens. If the bundled font is still loading at that point
 * the grid is sized for the fallback font, so the cells are measured again after the font arrives.
 */
function remeasureWhenFontLoads(
  terminal: Terminal,
  { font, fontSize }: { font: string; fontSize: number },
  /** The font the terminal should show now, or undefined once it is gone. */
  wanted: () => { font: string; fontSize: number } | undefined,
  onMeasured: () => void,
): void {
  const fonts = typeof document === "undefined" ? undefined : document.fonts;
  const spec = `${fontSize}px ${font}`;
  if (!fonts || fonts.check(spec)) return;
  void fonts
    .load(spec)
    .then(() => {
      // A later pick may have replaced this font while it loaded; only the font still wanted is applied.
      const now = wanted();
      if (!now || now.font !== font || now.fontSize !== fontSize) return;
      // xterm only re-measures when the option value changes, so it is set away and back.
      terminal.options.fontFamily = "monospace";
      terminal.options.fontFamily = font;
      onMeasured();
    })
    .catch(() => undefined);
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}
