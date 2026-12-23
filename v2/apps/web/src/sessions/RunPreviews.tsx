import type { RpcResponse, RunPreview } from "@zli-v2/contracts";
import { useEffect, useRef, useState } from "react";

import type { ZliBridge } from "../runtime/bridge.js";
import { Button, IconButton } from "../ui/Button.js";
import { ProviderMark } from "../ui/ProviderMark.js";
import { Segmented } from "../ui/Segmented.js";
import { readTerminal } from "./runChecks.js";
import type { PreviewState } from "./runPreview.js";
import type { RunView } from "./runView.js";

type PageSize = "desktop" | "tablet" | "phone";
const PAGE_WIDTH: Record<PageSize, number> = { desktop: 1_280, tablet: 820, phone: 390 };

const OUTPUT_LINES = 30;

type Dispatch = (request: unknown) => Promise<RpcResponse | undefined>;
type PreviewsBridge = NonNullable<ZliBridge["previews"]>;

/** Where a page goes inside its place: whole pixels within the border, centered, and never wider than the page. */
export function pageBounds(
  rect: Pick<DOMRect, "left" | "top" | "right" | "bottom">,
  pageWidth: number,
): RunPreview["bounds"] {
  const left = Math.max(0, Math.ceil(rect.left));
  const top = Math.max(0, Math.ceil(rect.top));
  const space = Math.max(1, Math.floor(rect.right) - left);
  const width = Math.min(space, pageWidth);
  return {
    x: left + Math.floor((space - width) / 2),
    y: top,
    width,
    height: Math.max(1, Math.floor(rect.bottom) - top),
  };
}

/** The pages are drawn over the window, so one hides while a dialog or menu of the app is on top of its place. */
function isCovered(surface: HTMLElement, { x, y, width, height }: RunPreview["bounds"]): boolean {
  if (typeof document.elementFromPoint !== "function") return false;
  return [
    [0.5, 0.5],
    [0.1, 0.1],
    [0.9, 0.1],
    [0.1, 0.9],
    [0.9, 0.9],
  ].some(([left = 0, top = 0]) => {
    const element = document.elementFromPoint(x + width * left, y + height * top);
    return element !== null && !surface.contains(element);
  });
}

/** Keeps the desktop app's pages over their places on screen, and closes them when this goes away. */
function usePlacedPreviews(
  bridge: PreviewsBridge | undefined,
  pages: readonly { worktreeId: string; url: string }[],
  pageWidth: number,
  surfaces: { current: Map<string, HTMLElement> },
): void {
  const wanted = JSON.stringify(pages);
  useEffect(() => {
    if (!bridge) return;
    const shown = JSON.parse(wanted) as { worktreeId: string; url: string }[];
    let last = "";
    let frame: number | undefined;
    const sync = () => {
      frame = undefined;
      const previews = shown.flatMap(({ worktreeId, url }) => {
        const surface = surfaces.current.get(worktreeId);
        if (!surface) return [];
        const bounds = pageBounds(surface.getBoundingClientRect(), pageWidth);
        return [{ worktreeId, url, pageWidth, bounds, visible: !isCovered(surface, bounds) }];
      });
      const key = JSON.stringify(previews);
      if (key === last) return;
      last = key;
      void bridge.set({ previews }).catch(() => undefined);
    };
    const schedule = () => {
      frame ??= requestAnimationFrame(sync);
    };
    sync();
    const resize = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : undefined;
    resize?.observe(document.documentElement);
    for (const surface of surfaces.current.values()) resize?.observe(surface);
    const mutations = new MutationObserver(schedule);
    mutations.observe(document.body, { childList: true, subtree: true, attributes: true });
    const events = ["resize", "scroll", "transitionend", "animationend"] as const;
    for (const event of events) window.addEventListener(event, schedule, true);
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      resize?.disconnect();
      mutations.disconnect();
      for (const event of events) window.removeEventListener(event, schedule, true);
    };
  }, [bridge, pageWidth, surfaces, wanted]);
  useEffect(() => () => void bridge?.set({ previews: [] }).catch(() => undefined), [bridge]);
}

/** The last lines a stopped preview command printed, which usually name what went wrong. */
function StoppedOutput({ dispatch, terminalId }: { dispatch: Dispatch; terminalId: string }) {
  const [text, setText] = useState("");
  useEffect(() => {
    let current = true;
    void readTerminal(dispatch, terminalId)
      .then((output) => current && setText(output.trim().split(/\r?\n/u).slice(-OUTPUT_LINES).join("\n")))
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, [dispatch, terminalId]);
  return text ? <pre className="runs-board-output runs-preview-output">{text}</pre> : null;
}

/** Every run's app next to the others, each in its own page at the same size. */
export function RunPreviews({
  bridge,
  runs,
  previews,
  terminals,
  dispatch,
  errors,
  starting,
  hideAgents,
  onStart,
  onOpen,
  onKeep,
}: {
  /** Absent outside the desktop app, where a page can only be opened on its own. */
  bridge: PreviewsBridge | undefined;
  runs: readonly RunView[];
  /** In run order. */
  previews: readonly PreviewState[];
  /** The terminal ZLI started each preview in, by run number. */
  terminals: ReadonlyMap<number, string>;
  dispatch: Dispatch;
  errors: ReadonlyMap<number, string>;
  starting: ReadonlySet<number>;
  hideAgents: boolean;
  onStart(runs: readonly RunView[]): void;
  onOpen(run: RunView, url: string): void;
  onKeep(run: RunView): void;
}) {
  const [size, setSize] = useState<PageSize>("desktop");
  const surfaces = useRef(new Map<string, HTMLElement>());
  const pages = runs.flatMap((run, position) => {
    const preview = previews[position];
    return preview?.kind === "ready" && run.worktree ? [{ worktreeId: run.worktree.worktreeId, url: preview.url }] : [];
  });
  usePlacedPreviews(bridge, pages, PAGE_WIDTH[size], surfaces);
  const startable = runs.filter((run, position) => {
    const kind = previews[position]?.kind;
    return run.worktree?.status === "ready" && !starting.has(run.index) && kind !== "ready" && kind !== "starting";
  });
  return (
    <div className="runs-previews">
      <div className="runs-previews-bar">
        {bridge ? (
          <Segmented<PageSize>
            label="Page size"
            value={size}
            options={[
              { value: "desktop", label: "Desktop" },
              { value: "tablet", label: "Tablet" },
              { value: "phone", label: "Phone" },
            ]}
            onChange={setSize}
          />
        ) : null}
        <Button size="sm" icon="play" disabled={startable.length === 0} onClick={() => onStart(startable)}>
          Start all previews
        </Button>
      </div>
      <ol className="runs-previews-columns" aria-label="Previews">
        {runs.map((run, position) => {
          const preview = previews[position] ?? { kind: "idle" };
          const worktreeId = run.worktree?.worktreeId;
          const terminalId = terminals.get(run.index);
          const busy = preview.kind === "starting" || starting.has(run.index);
          const problem = errors.get(run.index) ?? (preview.kind === "failed" ? preview.message : undefined);
          return (
            <li key={run.sessionId} className="runs-preview" aria-label={`Run ${run.index}'s preview`}>
              <div className="runs-preview-head">
                <span className="runs-board-number">Run {run.index}</span>
                {hideAgents ? null : (
                  <span className="runs-preview-name">
                    {run.session ? <ProviderMark provider={run.session.provider} size={13} /> : null}
                    <span>{run.approach ?? run.name}</span>
                  </span>
                )}
                {preview.kind === "ready" ? (
                  <>
                    {bridge && worktreeId ? (
                      <IconButton
                        label={`Reload run ${run.index}`}
                        icon="reload"
                        data-tooltip-side="top"
                        size="sm"
                        onClick={() => void bridge.reload(worktreeId).catch(() => undefined)}
                      />
                    ) : null}
                    <IconButton
                      label={`Open run ${run.index} in Browser`}
                      icon="globe"
                      data-tooltip-side="top"
                      size="sm"
                      onClick={() => onOpen(run, preview.url)}
                    />
                  </>
                ) : null}
                <Button size="sm" disabled={!run.session || run.state === "running"} onClick={() => onKeep(run)}>
                  Keep this one
                </Button>
              </div>
              <div
                className="runs-preview-page"
                ref={(element) => {
                  if (!worktreeId) return;
                  if (element) surfaces.current.set(worktreeId, element);
                  else surfaces.current.delete(worktreeId);
                }}
              >
                {preview.kind === "ready" ? (
                  <p className="runs-compare-empty">{bridge ? preview.url : `Running at ${preview.url}`}</p>
                ) : problem ? (
                  <p className="runs-compare-error" role="alert">
                    {problem}
                  </p>
                ) : null}
                {preview.kind === "failed" && terminalId && !errors.has(run.index) ? (
                  <StoppedOutput key={terminalId} dispatch={dispatch} terminalId={terminalId} />
                ) : null}
                {preview.kind === "ready" ? null : (
                  <Button
                    size="sm"
                    icon="play"
                    loading={busy}
                    disabled={busy || !worktreeId}
                    onClick={() => onStart([run])}
                  >
                    {busy ? "Starting" : problem ? "Try again" : "Start preview"}
                  </Button>
                )}
              </div>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
