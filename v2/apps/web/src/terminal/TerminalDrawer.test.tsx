// @vitest-environment jsdom

import {
  CommandId,
  EnvironmentId,
  ProjectId,
  type RuntimeProjection,
  TerminalId,
  type TerminalProjection,
  WorktreeId,
} from "@zli-v2/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { FileIndexProvider, type OpenFileRequest } from "../files/FileIndex.js";
import type { ZliBridge } from "../runtime/bridge.js";
import { RuntimeProvider } from "../runtime/RuntimeProvider.js";
import { markPanelTerminal } from "./panelTerminals.js";
import { drawerTerminals, MAX_TERMINALS, nextTerminalTitle, TerminalDrawer } from "./TerminalDrawer.js";

type FakeLink = {
  text: string;
  range: { start: { x: number; y: number }; end: { x: number; y: number } };
  activate(event: { ctrlKey: boolean; metaKey: boolean }, text: string): void;
};

const xterm = vi.hoisted(() => {
  class FakeTerminal {
    static instances: FakeTerminal[] = [];
    cols = 80;
    rows = 24;
    readonly written: Array<string | Uint8Array> = [];
    resets = 0;
    disposed = false;
    private dataListener: ((data: string) => void) | undefined;
    readonly lines: string[] = [];
    readonly linkProviders: Array<{
      provideLinks(line: number, callback: (links: FakeLink[] | undefined) => void): void;
    }> = [];
    readonly buffer = {
      active: {
        type: "normal",
        viewportY: 0,
        baseY: 0,
        getLine: (index: number) => ({ translateToString: () => this.lines[index] ?? "" }),
      },
    };
    readonly options: Record<string, unknown>;
    readonly unicode = { activeVersion: "6" };
    readonly addons: unknown[] = [];
    constructor(options: Record<string, unknown> = {}) {
      this.options = { ...options };
      if (typeof options.cols === "number") this.cols = options.cols;
      if (typeof options.rows === "number") this.rows = options.rows;
      FakeTerminal.instances.push(this);
    }
    loadAddon(addon: unknown): void {
      if (addon instanceof FakeWebglAddon && FakeWebglAddon.unavailable) throw new Error("WebGL2 not supported");
      this.addons.push(addon);
    }
    open(): void {}
    focus(): void {}
    private readonly parsed: Array<() => void> = [];
    write(data: string | Uint8Array, done?: () => void): void {
      this.written.push(data);
      if (done) this.parsed.push(done);
    }
    /** Finishes parsing everything written so far, which the real terminal does a little later. */
    drawn(): void {
      for (const done of this.parsed.splice(0)) done();
    }
    hasSelection(): boolean {
      return false;
    }
    reset(): void {
      this.resets += 1;
      this.written.length = 0;
    }
    onData(listener: (data: string) => void) {
      this.dataListener = listener;
      return { dispose: () => (this.dataListener = undefined) };
    }
    registerLinkProvider(provider: FakeTerminal["linkProviders"][number]) {
      this.linkProviders.push(provider);
      return { dispose: () => undefined };
    }
    onRender() {
      return { dispose: () => undefined };
    }
    type(data: string): void {
      this.dataListener?.(data);
    }
    text(): string {
      const decoder = new TextDecoder();
      return this.written
        .map((entry) => (typeof entry === "string" ? entry : decoder.decode(entry, { stream: true })))
        .join("");
    }
    dispose(): void {
      this.disposed = true;
    }
  }
  class FakeWebglAddon {
    static unavailable = false;
    disposed = false;
    private contextLossListener: (() => void) | undefined;
    onContextLoss(listener: () => void) {
      this.contextLossListener = listener;
      return { dispose: () => (this.contextLossListener = undefined) };
    }
    loseContext(): void {
      this.contextLossListener?.();
    }
    dispose(): void {
      this.disposed = true;
    }
  }
  class FakeUnicode11Addon {}
  return { FakeTerminal, FakeWebglAddon, FakeUnicode11Addon };
});

vi.mock("@xterm/xterm", () => ({ Terminal: xterm.FakeTerminal }));
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit(): void {}
  },
}));
vi.mock("@xterm/addon-webgl", () => ({ WebglAddon: xterm.FakeWebglAddon }));
vi.mock("@xterm/addon-unicode11", () => ({ Unicode11Addon: xterm.FakeUnicode11Addon }));
vi.mock("@xterm/xterm/css/xterm.css", () => ({}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const worktreeId = WorktreeId.parse("00000000-0000-4000-8000-000000000011");
const firstId = TerminalId.parse("00000000-0000-4000-8000-000000000021");
const secondId = TerminalId.parse("00000000-0000-4000-8000-000000000022");

function projectionWith(terminals: TerminalProjection[]): RuntimeProjection {
  return {
    environment: {
      environmentId: EnvironmentId.parse("00000000-0000-4000-8000-000000000001"),
      label: "Local",
      protocolVersion: 1,
      capabilities: { terminals: true },
    },
    projects: [{ projectId: ProjectId.parse("00000000-0000-4000-8000-000000000010"), path: "C:/repo", name: "repo" }],
    worktrees: [
      {
        worktreeId,
        projectId: ProjectId.parse("00000000-0000-4000-8000-000000000010"),
        path: "C:/repo",
        branch: "main",
        status: "ready",
      },
    ],
    threads: [],
    terminals,
    browserTabs: [],
    attention: [],
    lastSequence: 1,
  };
}

type TerminalListener = Parameters<ZliBridge["runtime"]["onTerminal"]>[0];

function makeBridge() {
  const listeners = new Set<TerminalListener>();
  const dispatched: Array<{ command: Record<string, unknown> }> = [];
  const attaches: Array<[string, number | undefined]> = [];
  const bridge = {
    runtime: {
      dispatch: vi.fn(async (request: { command: Record<string, unknown> }) => {
        dispatched.push(request);
        return {
          commandId: CommandId.parse("00000000-0000-4000-8000-000000000099"),
          accepted: true as const,
          ...(request.command.type === "files.list"
            ? { result: { files: [{ path: "src/app.ts" }, { path: "README.md" }], truncated: false } }
            : {}),
        };
      }),
      getProjection: async () => projectionWith([]),
      onProjection: () => () => undefined,
      attachTerminal: vi.fn(async (terminalId: string, afterSequence?: number) => {
        attaches.push([terminalId, afterSequence]);
        return { accepted: true };
      }),
      onTerminal: (listener: TerminalListener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  } as unknown as ZliBridge;
  const emit = (message: Parameters<TerminalListener>[0]) => {
    for (const listener of listeners) listener(message);
  };
  return { bridge, dispatched, attaches, emit };
}

const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

async function render(
  bridge: ZliBridge,
  terminals: TerminalProjection[],
  sessionId?: string,
  onOpenFile?: (request: OpenFileRequest) => void,
  options: { autoStart?: boolean; onClose?: () => void; place?: "bottom" | "side"; tabsHost?: HTMLElement } = {},
) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const projection = projectionWith(terminals);
  const drawer = (
    <TerminalDrawer
      projection={projection}
      worktree={projection.worktrees[0]}
      sessionId={sessionId}
      height={280}
      maxHeight={600}
      onHeightChange={() => undefined}
      autoStart={options.autoStart ?? true}
      onClose={options.onClose ?? (() => undefined)}
      place={options.place}
      tabsHost={options.tabsHost}
    />
  );
  await act(async () => {
    root.render(
      <RuntimeProvider bridge={bridge}>
        {onOpenFile ? <FileIndexProvider onOpenFile={onOpenFile}>{drawer}</FileIndexProvider> : drawer}
      </RuntimeProvider>,
    );
  });
  return container;
}

const button = (container: HTMLElement, name: string) =>
  [...container.querySelectorAll("button")].find(
    (candidate) => candidate.textContent?.trim() === name || candidate.getAttribute("aria-label") === name,
  );

// The drawer loads TerminalView lazily. Loading it once up front keeps the first render from racing the import.
beforeAll(async () => {
  await import("./TerminalView.js");
});

beforeEach(() => {
  xterm.FakeTerminal.instances.length = 0;
  xterm.FakeWebglAddon.unavailable = false;
});
afterEach(() => document.body.replaceChildren());

describe("TerminalDrawer", () => {
  it("opens file paths in the output with Ctrl+click", async () => {
    const { bridge } = makeBridge();
    const opened: OpenFileRequest[] = [];
    await render(
      bridge,
      [{ terminalId: firstId, worktreeId, title: "Terminal 1", status: "running", lastSequence: 0 }],
      undefined,
      (request) => opened.push(request),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const terminal = xterm.FakeTerminal.instances[0];
    if (!terminal) throw new Error("No terminal");
    terminal.lines[0] = "error at C:\\repo\\src\\app.ts:12:5 and see README.md";
    let links: FakeLink[] | undefined;
    terminal.linkProviders[0]?.provideLinks(1, (found) => {
      links = found;
    });
    expect(links?.map((link) => link.text)).toEqual(["C:\\repo\\src\\app.ts:12:5", "README.md"]);
    expect(links?.[0]?.range).toEqual({ start: { x: 10, y: 1 }, end: { x: 32, y: 1 } });

    links?.[0]?.activate({ ctrlKey: false, metaKey: false }, "");
    expect(opened).toEqual([]);
    links?.[0]?.activate({ ctrlKey: true, metaKey: false }, "");
    expect(opened).toEqual([{ worktreeId, path: "src/app.ts", line: 12, column: 5 }]);
  });

  it("draws with WebGL and Unicode 11 widths so agent logos and borders join up", async () => {
    const { bridge } = makeBridge();
    await render(bridge, [
      { terminalId: firstId, worktreeId, title: "Terminal 1", status: "running", lastSequence: 0 },
    ]);
    const terminal = xterm.FakeTerminal.instances[0];
    expect(terminal?.unicode.activeVersion).toBe("11");
    expect(terminal?.addons.some((addon) => addon instanceof xterm.FakeUnicode11Addon)).toBe(true);
    expect(terminal?.addons.some((addon) => addon instanceof xterm.FakeWebglAddon)).toBe(true);
    expect(terminal?.options.lineHeight).toBe(1.15);
  });

  it("waits for an offscreen terminal to become visible before allocating WebGL", async () => {
    let show: (visible: boolean) => void = () => {
      throw new Error("Terminal was not observed");
    };
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        disconnect() {}
        observe() {}
        constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
          show = (isIntersecting) => callback([{ isIntersecting }]);
        }
      },
    );
    try {
      await render(makeBridge().bridge, [
        { terminalId: firstId, worktreeId, title: "Terminal 1", status: "running", lastSequence: 0 },
      ]);
      const hasWebgl = () =>
        xterm.FakeTerminal.instances[0]?.addons.some((addon) => addon instanceof xterm.FakeWebglAddon);
      show(false);
      expect(hasWebgl()).toBe(false);
      show(true);
      expect(hasWebgl()).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("gives up WebGL while hidden, then a quiet shell's scrollback, and draws both again when shown", async () => {
    vi.useFakeTimers();
    const shows = new Map<Element, (visible: boolean) => void>();
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        disconnect() {}
        observe(element: Element) {
          shows.set(element, (isIntersecting) => this.callback([{ isIntersecting }]));
        }
        constructor(private readonly callback: (entries: { isIntersecting: boolean }[]) => void) {}
      },
    );
    try {
      const { bridge, attaches, dispatched, emit } = makeBridge();
      const container = await render(bridge, [
        { terminalId: firstId, worktreeId, title: "Terminal 1", status: "running", lastSequence: 0 },
        { terminalId: secondId, worktreeId, title: "Terminal 2", status: "running", lastSequence: 0 },
      ]);
      const host = container.querySelector(".drawer-pane[hidden] .terminal-output") as HTMLElement;
      const view = xterm.FakeTerminal.instances[0] as InstanceType<typeof xterm.FakeTerminal>;
      const chunk = (sequence: number, text: string) => ({
        terminalId: firstId,
        sequence,
        bytesBase64: base64(new TextEncoder().encode(text)),
      });
      const history = (chunks: ReturnType<typeof chunk>[]) =>
        act(async () =>
          emit({
            kind: "snapshot",
            snapshot: { terminalId: firstId, chunks, nextSequence: chunks.length, truncated: false } as never,
          }),
        );
      await history([chunk(1, "one ")]);
      // Its size is not known before it shows, so the shell is told none.
      const resized = () => dispatched.filter(({ command }) => command.type === "terminal.resize");
      act(() => vi.advanceTimersByTime(200));
      expect(new Set(resized().map(({ command }) => command.terminalId))).toEqual(new Set([secondId]));
      act(() => shows.get(host)?.(true));
      const webgl = () => view.addons.filter((addon) => addon instanceof xterm.FakeWebglAddon && !addon.disposed);
      expect(webgl()).toHaveLength(1);
      act(() => shows.get(host)?.(false));
      act(() => vi.advanceTimersByTime(9_000));
      expect(webgl()).toHaveLength(1);
      act(() => vi.advanceTimersByTime(2_000));
      expect(webgl()).toHaveLength(0);
      act(() => shows.get(host)?.(true));
      expect(webgl()).toHaveLength(1);

      act(() => shows.get(host)?.(false));
      view.cols = 120;
      view.rows = 40;
      await act(async () => vi.advanceTimersByTime(5 * 60_000));
      // The view is let go a frame later, as when a pane closes.
      await act(async () => vi.advanceTimersByTime(100));
      expect(view.disposed).toBe(true);
      const attached = attaches.length;
      // New output wakes it, and everything is drawn again: an old question is not answered twice, a new one is.
      await act(async () => emit({ kind: "stream", message: { kind: "chunk", chunk: chunk(2, "two") } as never }));
      expect(attaches.slice(attached)).toEqual([[firstId, 0]]);
      const again = xterm.FakeTerminal.instances.at(-1) as InstanceType<typeof xterm.FakeTerminal>;
      await history([chunk(1, "one "), chunk(2, "two")]);
      expect(again.text()).toBe("one two");
      // Still hidden, so it cannot be measured: it is drawn at the size the shell writes for.
      expect([again.cols, again.rows]).toEqual([120, 40]);
      const writes = () => dispatched.filter((request) => request.command.type === "terminal.write").length;
      again.type("\x1b[?1;2c");
      again.type("\x1b[O");
      expect(writes()).toBe(0);
      again.drawn();
      again.type("\x1b[?1;2c");
      expect(writes()).toBe(1);

      // A shell that ends while parked still says so, once, under everything it printed.
      act(() => shows.get(host)?.(false));
      await act(async () => vi.advanceTimersByTime(5 * 60_000));
      await act(async () => vi.advanceTimersByTime(100));
      expect(again.disposed).toBe(true);
      await act(async () => emit({ kind: "stream", message: { kind: "exit", terminalId: firstId, code: 1 } as never }));
      await history([chunk(1, "one "), chunk(2, "two"), chunk(3, " bye")]);
      const last = xterm.FakeTerminal.instances.at(-1) as InstanceType<typeof xterm.FakeTerminal>;
      expect(last.text()).toBe("one two bye\r\n\x1b[90m[process exited with code 1]\x1b[0m\r\n");
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("keeps a hidden terminal whose first output the runtime may have dropped", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        disconnect() {}
        observe() {
          this.callback([{ isIntersecting: false }]);
        }
        constructor(private readonly callback: (entries: { isIntersecting: boolean }[]) => void) {}
      },
    );
    try {
      const { bridge, emit } = makeBridge();
      await render(bridge, [
        { terminalId: firstId, worktreeId, title: "Terminal 1", status: "running", lastSequence: 0 },
        { terminalId: secondId, worktreeId, title: "Terminal 2", status: "running", lastSequence: 0 },
      ]);
      const view = xterm.FakeTerminal.instances[0];
      // A progress line redraws itself in place: thousands of chunks, one row on screen.
      const progress = base64(new TextEncoder().encode("\r50%"));
      const chunks = Array.from({ length: 5_000 }, (_, index) => ({
        terminalId: firstId,
        sequence: index + 1,
        bytesBase64: progress,
      }));
      await act(async () =>
        emit({ kind: "snapshot", snapshot: { terminalId: firstId, chunks, nextSequence: 5_000, truncated: false } }),
      );
      await act(async () => vi.advanceTimersByTime(6 * 60_000));
      await act(async () => vi.advanceTimersByTime(100));
      expect(view?.disposed).toBe(false);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("drops the line height to 1 when WebGL is unavailable", async () => {
    xterm.FakeWebglAddon.unavailable = true;
    const { bridge } = makeBridge();
    await render(bridge, [
      { terminalId: firstId, worktreeId, title: "Terminal 1", status: "running", lastSequence: 0 },
    ]);
    const terminal = xterm.FakeTerminal.instances[0];
    expect(terminal?.addons.some((addon) => addon instanceof xterm.FakeWebglAddon)).toBe(false);
    expect(terminal?.options.lineHeight).toBe(1);
  });

  it("falls back to the DOM renderer when the WebGL context is lost", async () => {
    const { bridge } = makeBridge();
    await render(bridge, [
      { terminalId: firstId, worktreeId, title: "Terminal 1", status: "running", lastSequence: 0 },
    ]);
    const terminal = xterm.FakeTerminal.instances[0];
    const webgl = terminal?.addons.find((addon) => addon instanceof xterm.FakeWebglAddon);
    if (!(webgl instanceof xterm.FakeWebglAddon)) throw new Error("No WebGL renderer");
    act(() => webgl.loseContext());
    expect(webgl.disposed).toBe(true);
    expect(terminal?.options.lineHeight).toBe(1);
  });

  it("replays buffered bytes, decoding characters split across chunks", async () => {
    const { bridge, attaches, emit } = makeBridge();
    await render(bridge, [
      { terminalId: firstId, worktreeId, title: "Terminal 1", status: "running", lastSequence: 3 },
    ]);
    expect(attaches[0]).toEqual([firstId, 0]);
    const euro = new TextEncoder().encode("€");
    await act(async () => {
      emit({
        kind: "snapshot",
        snapshot: {
          terminalId: firstId,
          chunks: [
            { terminalId: firstId, sequence: 1, bytesBase64: base64(new TextEncoder().encode("price ")) },
            { terminalId: firstId, sequence: 2, bytesBase64: base64(euro.subarray(0, 2)) },
          ],
          nextSequence: 2,
          truncated: false,
        },
      });
      emit({
        kind: "stream",
        message: { kind: "chunk", chunk: { terminalId: firstId, sequence: 3, bytesBase64: base64(euro.subarray(2)) } },
      });
      emit({
        kind: "stream",
        message: { kind: "chunk", chunk: { terminalId: firstId, sequence: 3, bytesBase64: base64(euro.subarray(2)) } },
      });
    });
    expect(xterm.FakeTerminal.instances[0]?.text()).toBe("price €");
  });

  it("sends raw keystrokes, including control characters, as terminal writes", async () => {
    const { bridge, dispatched } = makeBridge();
    await render(bridge, [
      { terminalId: firstId, worktreeId, title: "Terminal 1", status: "running", lastSequence: 0 },
    ]);
    await act(async () => {
      xterm.FakeTerminal.instances[0]?.type("\x03");
      xterm.FakeTerminal.instances[0]?.type("\x1b[A");
    });
    const writes = dispatched.filter((request) => request.command.type === "terminal.write");
    expect(writes.map((request) => request.command.data)).toEqual(["\x03", "\x1b[A"]);
    expect(dispatched.some((request) => request.command.type === "terminal.resize")).toBe(true);
  });

  it("redraws the full history when a restarted runtime resets terminal sequences", async () => {
    const { bridge, attaches, emit } = makeBridge();
    await render(bridge, [
      { terminalId: firstId, worktreeId, title: "Terminal 1", status: "running", lastSequence: 5 },
    ]);
    await act(async () => {
      emit({
        kind: "snapshot",
        snapshot: {
          terminalId: firstId,
          chunks: [{ terminalId: firstId, sequence: 1, bytesBase64: base64(new TextEncoder().encode("old")) }],
          nextSequence: 5,
          truncated: false,
        },
      });
      emit({ kind: "snapshot", snapshot: { terminalId: firstId, chunks: [], nextSequence: 2, truncated: false } });
    });
    expect(xterm.FakeTerminal.instances[0]?.resets).toBe(1);
    expect(attaches.at(-1)).toEqual([firstId, 0]);
  });

  it("shows the exit once when two attaches to an ended terminal each report it", async () => {
    const { bridge, emit } = makeBridge();
    await render(bridge, [
      { terminalId: firstId, worktreeId, title: "Terminal 1", status: "running", lastSequence: 0 },
    ]);
    await act(async () => {
      for (let answer = 0; answer < 2; answer += 1) {
        emit({ kind: "snapshot", snapshot: { terminalId: firstId, chunks: [], nextSequence: 0, truncated: false } });
        emit({ kind: "stream", message: { kind: "exit", terminalId: firstId, code: 3, signal: null } });
      }
    });
    expect(xterm.FakeTerminal.instances[0]?.text().match(/exited with code 3/gu)).toHaveLength(1);
  });

  it("ignores a snapshot answering another attach and asks again from its own position", async () => {
    const { bridge, attaches, emit } = makeBridge();
    await render(bridge, [
      { terminalId: firstId, worktreeId, title: "Terminal 1", status: "running", lastSequence: 9 },
    ]);
    await act(async () => {
      emit({
        kind: "snapshot",
        snapshot: {
          terminalId: firstId,
          chunks: [{ terminalId: firstId, sequence: 9, bytesBase64: base64(new TextEncoder().encode("tail")) }],
          nextSequence: 9,
          truncated: false,
        },
      });
      emit({
        kind: "stream",
        message: {
          kind: "chunk",
          chunk: { terminalId: firstId, sequence: 10, bytesBase64: base64(new TextEncoder().encode("x")) },
        },
      });
    });
    expect(xterm.FakeTerminal.instances[0]?.text()).toBe("");
    await vi.waitFor(() => expect(attaches.length).toBeGreaterThan(1));
    expect(attaches.every(([, afterSequence]) => afterSequence === 0)).toBe(true);
  });

  it("shows each shell as a tab, one at a time, and leaves agent CLIs and exited shells out", async () => {
    const thirdId = TerminalId.parse("00000000-0000-4000-8000-000000000024");
    const { bridge, attaches } = makeBridge();
    const container = await render(bridge, [
      { terminalId: firstId, worktreeId, title: "Terminal 1", status: "exited", lastSequence: 0 },
      { terminalId: secondId, worktreeId, title: "Terminal 2", status: "running", lastSequence: 0 },
      { terminalId: thirdId, worktreeId, title: "Terminal 3", status: "running", lastSequence: 0 },
      {
        terminalId: TerminalId.parse("00000000-0000-4000-8000-000000000023"),
        worktreeId,
        title: "Claude Code",
        status: "running",
        lastSequence: 0,
        kind: "agent",
        agent: { provider: "claude-code" },
      },
    ]);
    const tabs = () => [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    expect(tabs().map((tab) => tab.textContent)).toEqual(["Terminal 2", "Terminal 3"]);
    expect(new Set(attaches.map(([terminalId]) => terminalId))).toEqual(new Set([secondId, thirdId]));
    // The newest shell shows; the other waits behind its tab.
    const shown = () =>
      [...container.querySelectorAll<HTMLElement>(".drawer-pane:not([hidden])")].map((pane) => pane.id);
    expect(shown()).toEqual([`drawer-pane-${thirdId}`]);
    await act(async () => tabs()[0]?.click());
    expect(shown()).toEqual([`drawer-pane-${secondId}`]);
    expect(tabs()[0]?.getAttribute("aria-selected")).toBe("true");
  });

  it("keeps the right panel's shells apart from the drawer's, each its own tab in the panel's strip", async () => {
    const { bridge, dispatched } = makeBridge();
    // A shell id no other test uses: which shells belong to the panel is remembered for the whole run.
    const sideId = TerminalId.parse("00000000-0000-4000-8000-000000000031");
    markPanelTerminal(sideId);
    const shells: TerminalProjection[] = [
      { terminalId: firstId, worktreeId, title: "Terminal 1", status: "running", lastSequence: 0 },
      { terminalId: sideId, worktreeId, title: "Terminal 1", status: "running", lastSequence: 0 },
    ];
    const bottom = await render(bridge, shells);
    expect([...bottom.querySelectorAll('[role="tab"]')].map((tab) => tab.getAttribute("aria-controls"))).toEqual([
      `drawer-pane-${firstId}`,
    ]);
    document.body.replaceChildren();

    const strip = document.createElement("div");
    document.body.append(strip);
    const side = await render(bridge, shells, undefined, undefined, { place: "side", tabsHost: strip });
    expect([...strip.querySelectorAll('[role="tab"]')].map((tab) => tab.getAttribute("aria-controls"))).toEqual([
      `drawer-pane-${sideId}`,
    ]);
    expect(side.querySelector(".drawer-tabs")?.closest("header")?.hidden).toBe(true);
    // A new shell beside the chat counts only the panel's own: the drawer's Terminal 1 does not take its number.
    await act(async () => strip.querySelector<HTMLButtonElement>('[aria-label="Stop Terminal 1"]')?.click());
    expect(dispatched.some((request) => request.command.type === "terminal.stop")).toBe(true);
  });

  it("shows only the chat's own shells and numbers new ones within that chat", async () => {
    const sessionId = "00000000-0000-4000-8000-000000000201";
    const otherSession = "00000000-0000-4000-8000-000000000202";
    const { bridge, dispatched } = makeBridge();
    const container = await render(
      bridge,
      [
        { terminalId: firstId, worktreeId, title: "Terminal 1", status: "running", lastSequence: 0, sessionId },
        {
          terminalId: secondId,
          worktreeId,
          title: "Terminal 4",
          status: "running",
          lastSequence: 0,
          sessionId: otherSession,
        },
      ] as TerminalProjection[],
      sessionId,
    );
    expect([...container.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent)).toEqual(["Terminal 1"]);
    // The chat already had a shell, so opening the drawer started none.
    expect(dispatched.filter((request) => request.command.type === "terminal.create")).toHaveLength(0);
    await act(async () => button(container, "New terminal")?.click());
    expect(dispatched.at(-1)?.command).toMatchObject({
      type: "terminal.create",
      worktreeId,
      sessionId,
      title: "Terminal 2",
    });
  });

  it("starts a fresh shell for a new chat instead of showing another chat's", async () => {
    const { bridge, dispatched } = makeBridge();
    await render(
      bridge,
      [
        {
          terminalId: firstId,
          worktreeId,
          title: "Terminal 1",
          status: "running",
          lastSequence: 0,
          sessionId: "00000000-0000-4000-8000-000000000202",
        },
      ] as TerminalProjection[],
      "00000000-0000-4000-8000-000000000201",
    );
    expect(dispatched.at(-1)?.command).toMatchObject({
      type: "terminal.create",
      sessionId: "00000000-0000-4000-8000-000000000201",
      title: "Terminal 1",
    });
  });

  it("keeps a shell no chat owns in view when a chat opens, and starts no other", async () => {
    const { bridge, dispatched } = makeBridge();
    const container = await render(
      bridge,
      [{ terminalId: firstId, worktreeId, title: "Terminal 1", status: "running", lastSequence: 0 }],
      "00000000-0000-4000-8000-000000000201",
    );
    expect([...container.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent)).toEqual(["Terminal 1"]);
    expect(dispatched.filter((request) => request.command.type === "terminal.create")).toHaveLength(0);
  });

  it("stops a running shell from its tab, and closing the last one closes the drawer", async () => {
    const { bridge, dispatched } = makeBridge();
    const onClose = vi.fn();
    const container = await render(
      bridge,
      [{ terminalId: firstId, worktreeId, title: "Terminal 1", status: "running", lastSequence: 0 }],
      undefined,
      undefined,
      { onClose },
    );
    await act(async () => button(container, "Stop Terminal 1")?.click());
    expect(dispatched.at(-1)?.command).toEqual({ type: "terminal.stop", terminalId: firstId });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".drawer-pane-state")?.textContent).toBe("Stopping");
  });

  it("starts a shell by itself when it opens on a worktree with none", async () => {
    const { bridge, dispatched } = makeBridge();
    await render(bridge, []);
    const creates = dispatched.filter((request) => request.command.type === "terminal.create");
    expect(creates).toHaveLength(1);
    expect(creates[0]?.command).toMatchObject({ worktreeId, cwd: "C:/repo", title: "Terminal 1" });
  });

  it("still starts a shell when the worktree only has a command's output, such as its setup script", async () => {
    const { bridge, dispatched } = makeBridge();
    await render(bridge, [
      { terminalId: firstId, worktreeId, title: "pnpm install", status: "running", lastSequence: 0 },
    ]);
    const creates = dispatched.filter((request) => request.command.type === "terminal.create");
    expect(creates).toHaveLength(1);
    expect(creates[0]?.command).toMatchObject({ worktreeId, title: "Terminal 1" });
  });

  it("keeps a command's output in front when it starts a shell beside it", async () => {
    const { bridge, dispatched } = makeBridge();
    const output: TerminalProjection = {
      terminalId: firstId,
      worktreeId,
      title: "Run a command",
      status: "running",
      lastSequence: 0,
    };
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const show = async (terminals: TerminalProjection[]) => {
      const projection = projectionWith(terminals);
      await act(async () => {
        root.render(
          <RuntimeProvider bridge={bridge}>
            <TerminalDrawer
              projection={projection}
              worktree={projection.worktrees[0]}
              sessionId={undefined}
              height={280}
              maxHeight={600}
              onHeightChange={() => undefined}
              onClose={() => undefined}
            />
          </RuntimeProvider>,
        );
      });
    };
    await show([output]);
    const create = dispatched.find((request) => request.command.type === "terminal.create")?.command;
    const shell = TerminalId.parse(create?.terminalId);
    // The new shell arrives last in the list, where the drawer would otherwise show it.
    await show([output, { terminalId: shell, worktreeId, title: "Terminal 1", status: "running", lastSequence: 0 }]);
    const selected = [...container.querySelectorAll('[role="tab"][aria-selected="true"]')];
    expect(selected.map((tab) => tab.textContent?.trim())).toEqual(["Run a command"]);
    await act(async () => root.unmount());
  });

  it("starts no second shell when the worktree already has one", async () => {
    const { bridge, dispatched } = makeBridge();
    await render(bridge, [
      { terminalId: firstId, worktreeId, title: "pnpm install", status: "exited", lastSequence: 0 },
      { terminalId: secondId, worktreeId, title: "Terminal 1", status: "running", lastSequence: 0 },
    ]);
    expect(dispatched.filter((request) => request.command.type === "terminal.create")).toHaveLength(0);
  });

  it("offers to start a shell when something else opened it on a worktree with none", async () => {
    const { bridge, dispatched } = makeBridge();
    const container = await render(bridge, [], undefined, undefined, { autoStart: false });
    expect(dispatched.filter((request) => request.command.type === "terminal.create")).toHaveLength(0);
    expect(container.querySelector(".terminal-drawer")?.classList.contains("is-compact")).toBe(true);
    expect(container.querySelector('[role="separator"]')).toBeNull();
    await act(async () => button(container, "Start terminal")?.click());
    expect(dispatched.at(-1)?.command).toMatchObject({ type: "terminal.create", worktreeId, cwd: "C:/repo" });
  });

  it("stops at ten shells", async () => {
    const { bridge } = makeBridge();
    const many = Array.from({ length: MAX_TERMINALS }, (_, index) => ({
      terminalId: TerminalId.parse(`00000000-0000-4000-8000-0000000003${String(index).padStart(2, "0")}`),
      worktreeId,
      title: `Terminal ${index + 1}`,
      status: "running" as const,
      lastSequence: 0,
    }));
    const container = await render(bridge, many);
    expect(container.querySelectorAll('[role="tab"]')).toHaveLength(MAX_TERMINALS);
    expect(button(container, "New terminal")?.disabled).toBe(true);
  });

  it("lists a worktree's shells and names the next one", () => {
    const shared = { worktreeId, title: "t", status: "running" as const };
    const terminals = [
      { ...shared, terminalId: firstId },
      { ...shared, terminalId: secondId, kind: "agent" as const },
      {
        ...shared,
        terminalId: TerminalId.parse("00000000-0000-4000-8000-000000000025"),
        title: "Terminal 2",
        status: "exited" as const,
      },
      // A command that finished stays, so its output can be read.
      { ...shared, terminalId: TerminalId.parse("00000000-0000-4000-8000-000000000026"), status: "exited" as const },
    ] as TerminalProjection[];
    expect(drawerTerminals(terminals, worktreeId).map((terminal) => terminal.terminalId)).toEqual([
      firstId,
      TerminalId.parse("00000000-0000-4000-8000-000000000026"),
    ]);
    expect(drawerTerminals(terminals, undefined)).toEqual([]);
    expect(nextTerminalTitle([])).toBe("Terminal 1");
    expect(nextTerminalTitle([{ ...shared, terminalId: firstId, title: "Terminal 3" }] as TerminalProjection[])).toBe(
      "Terminal 4",
    );
  });
});
