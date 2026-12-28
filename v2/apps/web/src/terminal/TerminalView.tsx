import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebglAddon } from "@xterm/addon-webgl";
import { type ITheme, Terminal } from "@xterm/xterm";
import { useEffect, useRef, useState } from "react";
import "@xterm/xterm/css/xterm.css";

import { type RpcResponse, TERMINAL_HISTORY } from "@zli-v2/contracts";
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
/** Hidden this long, a terminal gives its graphics memory back; flipping between tabs sooner keeps it. */
const RELEASE_WEBGL_MS = 10_000;
/**
 * A quiet shell hidden this long lets its scrollback go, as long as the runtime still has all of it. It is drawn
 * again when the tab shows or the shell prints something.
 */
const PARK_MS = 5 * 60_000;
/** What xterm answers by itself when output asks about the terminal: its type, the cursor's place, its colors, focus. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: terminal replies start with ESC.
const TERMINAL_REPLY = /^\x1b(?:\[(?:[IO]|[?>]?[\d;$]*[cnRy])|\]\d+;|P)/u;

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
  /** The same at once, for a shell that just started. */
  const syncSizeRef = useRef<(() => void) | undefined>(undefined);
  const fileLinksRef = useRef(fileLinks);
  fileLinksRef.current = fileLinks;
  const autoFocusRef = useRef(autoFocus);
  const onFocusRef = useRef(onFocus);
  onFocusRef.current = onFocus;
  const hostRef = useRef<HTMLDivElement>(null);
  const [parked, setParked] = useState(false);
  /** The last output drawn before the terminal was parked, and the size it was drawn at. */
  const parkedAt = useRef<{ sequence: number; cols: number; rows: number }>(undefined);
  /** How the shell ended, until the output before it is drawn. It is only said once. */
  const exitCode = useRef<number>(undefined);
  const terminalRef = useRef<Terminal | undefined>(undefined);
  const sendRef = useRef(send);
  const runningRef = useRef(running);
  sendRef.current = send;
  runningRef.current = running;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    if (parked) {
      const shown = new IntersectionObserver((entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setParked(false);
      });
      shown.observe(host);
      // A program may ask the terminal something and wait for the answer, so new output wakes it.
      const stopListening = bridge.runtime.onTerminal((message) => {
        if (message.kind !== "stream") return;
        const stream = message.message;
        if ((stream.kind === "chunk" ? stream.chunk.terminalId : stream.terminalId) !== terminalId) return;
        if (stream.kind === "exit") exitCode.current = stream.code;
        setParked(false);
      });
      return () => {
        shown.disconnect();
        stopListening();
      };
    }
    const terminal = new Terminal({
      fontFamily: fontRef.current.font,
      fontSize: fontRef.current.fontSize,
      lineHeight: 1.15,
      scrollback: 5_000,
      cursorBlink: false,
      theme: themeRef.current,
      // The Unicode 11 width tables need the proposed unicode API.
      allowProposedApi: true,
      // A hidden tab cannot be measured, and the shell still writes for the size it had.
      ...(parkedAt.current ? { cols: parkedAt.current.cols, rows: parkedAt.current.rows } : {}),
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
    let lastOutputAt = 0;
    // Everything drawn so far, counted as the runtime counts its history: below every limit, it has dropped none of it.
    let drawn = { chunks: 0, bytes: 0, lines: 0 };
    let missedOutput = false;
    const countDrawn = (bytes: Uint8Array) => {
      drawn.chunks += 1;
      drawn.bytes += bytes.length;
      drawn.lines += countLines(bytes);
    };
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
    /** Output from before the terminal was parked that is still being drawn again. */
    let redrawing = 0;
    const sayExit = () => {
      if (exitCode.current === undefined || exitShown) return;
      exitShown = true;
      flushWrites();
      terminal.write(`\r\n\x1b[90m[process exited with code ${exitCode.current}]\x1b[0m\r\n`);
      exitCode.current = undefined;
    };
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
        if (active) sayExit();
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
          drawn = { chunks: 0, bytes: 0, lines: 0 };
          missedOutput = false;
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
        // A restarted runtime numbers its history from scratch, so none of it is known to be drawn before.
        if (parkedAt.current && snapshot.nextSequence < parkedAt.current.sequence) parkedAt.current.sequence = 0;
        // The runtime already dropped output that came after what is drawn here.
        if (snapshot.truncated && lastSequence > 0) missedOutput = true;
        if (fresh.length > 0) {
          flushWrites();
          const output = fresh.map((chunk) => decodeBase64(chunk.bytesBase64));
          output.forEach(countDrawn);
          const drawnBefore = fresh.filter((chunk) => chunk.sequence <= (parkedAt.current?.sequence ?? 0)).length;
          if (drawnBefore > 0) {
            redrawing += 1;
            terminal.write(concatBytes(output.slice(0, drawnBefore)), () => {
              redrawing -= 1;
            });
          }
          if (output.length > drawnBefore) terminal.write(concatBytes(output.slice(drawnBefore)));
        }
        lastSequence = Math.max(lastSequence, snapshot.nextSequence);
        synced = true;
        sayExit();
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
        lastOutputAt = Date.now();
        const bytes = decodeBase64(stream.chunk.bytesBase64);
        countDrawn(bytes);
        queueWrite(bytes);
        lastSequence = stream.chunk.sequence;
      } else if (stream.kind === "snapshot_required") {
        attach();
      } else if (!exitShown) {
        exitCode.current = stream.code;
        if (synced) sayExit();
      }
    });

    const dataSubscription = terminal.onData((data) => {
      if (!runningRef.current) return;
      // A question in that output was answered when it was first drawn; again, the answer would be typed text.
      if (redrawing > 0 && TERMINAL_REPLY.test(data)) return;
      void sendRef.current({ type: "terminal.write", terminalId, data });
    });

    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    const syncSize = () => {
      // A hidden tab has no size to report; it is measured again when it shows.
      if (!active || host.closest("[hidden]")) return;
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
    const webgl = webglRenderer(terminal, scheduleResize);
    let releaseTimer: ReturnType<typeof setTimeout> | undefined;
    let parkTimer: ReturnType<typeof setTimeout> | undefined;
    const park = () => {
      const quietFor = Date.now() - lastOutputAt;
      if (quietFor < PARK_MS) {
        parkTimer = setTimeout(park, PARK_MS - quietFor);
        return;
      }
      const { viewportY, baseY, type } = terminal.buffer.active;
      // Only what looks the same drawn again: not a full-screen program, picked text, or a place read further up.
      const plain = type === "normal" && viewportY === baseY && !terminal.hasSelection();
      const kept =
        !missedOutput &&
        drawn.chunks < TERMINAL_HISTORY.maxChunks &&
        drawn.bytes < TERMINAL_HISTORY.maxBytes &&
        drawn.lines < TERMINAL_HISTORY.maxLines;
      if (!synced || !runningRef.current || !plain || !kept || !host.closest("[hidden]")) return;
      parkedAt.current = { sequence: lastSequence, cols: terminal.cols, rows: terminal.rows };
      setParked(true);
    };
    // A restored terminal can receive output long before its tab is first shown.
    const visibility =
      typeof IntersectionObserver === "undefined"
        ? undefined
        : new IntersectionObserver((entries) => {
            if (!active) return;
            clearTimeout(releaseTimer);
            clearTimeout(parkTimer);
            if (entries.at(-1)?.isIntersecting) {
              webgl.use();
              scheduleResize();
              return;
            }
            releaseTimer = setTimeout(webgl.release, RELEASE_WEBGL_MS);
            parkTimer = setTimeout(park, PARK_MS);
          });
    if (visibility) visibility.observe(host);
    else webgl.use();
    try {
      fit.fit();
    } catch {
      // Sizing is retried by the resize observer once the host has layout.
    }
    remeasureWhenFontLoads(terminal, fontRef.current, () => (active ? fontRef.current : undefined), scheduleResize);
    refitRef.current = scheduleResize;
    syncSizeRef.current = syncSize;
    // Coming back from parked is not opening: the person's focus stays where it is.
    if (autoFocusRef.current && parkedAt.current === undefined) terminal.focus();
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
      clearTimeout(releaseTimer);
      clearTimeout(parkTimer);
      webgl.release();
      dataSubscription.dispose();
      linkProvider.dispose();
      backgroundExtension.dispose();
      focusSubscription?.();
      unregisterModes();
      unsubscribe();
      terminalRef.current = undefined;
      refitRef.current = undefined;
      syncSizeRef.current = undefined;
      disposeAfterPendingSync(terminal);
    };
  }, [bridge, terminalId, parked]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a shell that starts, or another one, needs the size.
  useEffect(() => {
    if (running) syncSizeRef.current?.();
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

type WebglRendererSwitch = {
  /** Draws with WebGL, unless this terminal already had to fall back to the DOM renderer. */
  use(): void;
  /** Gives the graphics memory back while nobody sees the terminal. */
  release(): void;
};

/**
 * The WebGL renderer draws box-drawing, block, and Powerline characters as shapes that fill the cell,
 * so agent logos and borders join up even with the extra line height. The DOM renderer draws them
 * with the font, which leaves seams between rows, so the line height drops to 1 when it is in use.
 * WebGL is unavailable on some machines, and the browser drops the oldest contexts, the one on screen among
 * them, when more than 16 are open; both cases fall back to the DOM renderer.
 */
function webglRenderer(terminal: Terminal, onFallback: () => void): WebglRendererSwitch {
  let webgl: WebglAddon | undefined;
  let fellBack = false;
  const switchToDomRenderer = () => {
    fellBack = true;
    terminal.options.lineHeight = 1;
    onFallback();
  };
  return {
    use() {
      if (webgl || fellBack) return;
      try {
        const addon = new WebglAddon();
        addon.onContextLoss(() => {
          if (webgl !== addon) return;
          webgl = undefined;
          addon.dispose();
          switchToDomRenderer();
        });
        terminal.loadAddon(addon);
        webgl = addon;
      } catch {
        switchToDomRenderer();
      }
    },
    release() {
      const addon = webgl;
      if (!addon) return;
      webgl = undefined;
      // Disposing only drops the canvas; its context would count until the page collects garbage.
      const contexts = [...(terminal.element?.querySelectorAll("canvas") ?? [])].map((canvas) =>
        canvas.getContext("webgl2"),
      );
      addon.dispose();
      for (const context of contexts) context?.getExtension("WEBGL_lose_context")?.loseContext();
    },
  };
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

/** As the runtime counts them for its limit: output without a line break still counts as one. */
function countLines(bytes: Uint8Array): number {
  if (bytes.length === 0) return 0;
  let lines = 0;
  for (let at = bytes.indexOf(10); at >= 0; at = bytes.indexOf(10, at + 1)) lines += 1;
  return lines || 1;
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
