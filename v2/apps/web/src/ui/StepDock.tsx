import { type KeyboardEvent, type ReactNode, useId, useLayoutEffect, useRef } from "react";

import { cx } from "./Button.js";
import { type DockRow, dockShape } from "./dockShape.js";

/** Past this many, a tab in the narrowest chat tile is too thin for its slanted sides. */
export const MAX_DOCK_TABS = 8;

export type DockTab<Id extends string> = {
  id: Id;
  label: ReactNode;
  /** The words a screen reader says, with the state the icon shows. */
  name: string;
  icon: ReactNode;
  state: "done" | "now" | "todo" | "failed";
  /** Takes the label's place in a narrow card. */
  short?: string | undefined;
  /** Shown on hover when the tab is too small for its words. */
  title?: string | undefined;
};

/** The frame and the slanted pieces behind a `.step-dock`, drawn to the size of the element they sit in. */
export function DockShape({ selected = 0, count = 1, grow, tail }: DockRow & { selected?: number; count?: number }) {
  const shape = useRef<SVGSVGElement>(null);
  const rim = `dock-rim-${useId().replace(/\W/gu, "")}`;
  useLayoutEffect(() => {
    const dock = shape.current?.parentElement;
    if (!dock) return;
    const draw = () => {
      if (!dock.offsetWidth || !dock.offsetHeight) return;
      const { body, pieces } = dockShape(dock.offsetWidth, dock.offsetHeight, selected, count, { grow, tail });
      const paths = shape.current?.querySelectorAll("path") ?? [];
      for (const [at, path] of [...paths].entries()) path.setAttribute("d", pieces[at] ?? body);
    };
    draw();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(draw);
    observer.observe(dock);
    return () => observer.disconnect();
  }, [selected, count, grow, tail]);
  return (
    <svg ref={shape} className="step-dock-shape" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={rim} x1="0" y1="0" x2="0" y2="1">
          <stop className="step-dock-rim-top" offset="0" />
          <stop className="step-dock-rim" offset=".25" />
        </linearGradient>
      </defs>
      {Array.from({ length: count }, (_, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: a piece is only its place in the row.
        <path key={index} className="step-dock-piece" />
      ))}
      {tail ? <path className="step-dock-piece is-tail" /> : null}
      <path className="step-dock-frame" stroke={`url(#${rim})`} />
    </svg>
  );
}

/** What ties a panel to its tab: spread `dockPanelProps` on the panel of the `DockTabs` with the same id. */
export const dockPanelProps = (id: string, selected: string) => ({
  role: "tabpanel" as const,
  id: `${id}-panel`,
  "aria-labelledby": `${id}-${selected}`,
});

/**
 * The row of steps at the top of a `.step-dock`. Arrow keys, Home and End move between them. `grow` and `tail` match
 * the `DockShape` behind it.
 */
export function DockTabs<Id extends string>({
  id,
  label,
  tabs,
  selected,
  onSelect,
  grow = 1,
  tail = 0,
}: DockRow & {
  id: string;
  label: string;
  tabs: readonly DockTab<Id>[];
  selected: Id;
  onSelect(tab: Id): void;
}) {
  const index = tabs.findIndex((tab) => tab.id === selected);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const last = tabs.length - 1;
    const next =
      event.key === "ArrowRight"
        ? (index + 1) % tabs.length
        : event.key === "ArrowLeft"
          ? (index + last) % tabs.length
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? last
              : undefined;
    const tab = next === undefined ? undefined : tabs[next];
    if (!tab) return;
    event.preventDefault();
    onSelect(tab.id);
    event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')[next ?? 0]?.focus();
  };
  return (
    <div
      className="step-dock-tabs"
      role="tablist"
      aria-label={label}
      style={{
        gridTemplateColumns: tabs.map((tab) => `minmax(0, ${tab.id === selected ? grow : 1}fr)`).join(" "),
        marginRight: tail,
      }}
      onKeyDown={onKeyDown}
    >
      {tabs.map((tab) => (
        <button
          key={tab.id}
          id={`${id}-${tab.id}`}
          type="button"
          role="tab"
          className={cx("step-dock-tab", `is-${tab.state}`)}
          aria-selected={tab.id === selected}
          aria-controls={`${id}-panel`}
          aria-label={tab.name}
          title={tab.title}
          tabIndex={tab.id === selected ? 0 : -1}
          onClick={() => onSelect(tab.id)}
        >
          {tab.icon}
          {tab.label ? (
            <span className="step-dock-label" data-short={tab.short}>
              {tab.label}
            </span>
          ) : null}
        </button>
      ))}
    </div>
  );
}
