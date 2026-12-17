import { Fragment, type ReactNode, useLayoutEffect, useRef, useState } from "react";

import { IconButton } from "../ui/Button.js";
import { Icon, type IconName } from "../ui/Icon.js";
import { MenuButton, type MenuItem } from "../ui/Menu.js";
import type { Lines, LineTarget } from "./sidebarCustom.js";
import { useItemDrag } from "./useItemDrag.js";

type About = { name: string; icon?: IconName; fixed?: boolean };

/**
 * The lines of something, as rows of pieces to drag along a line, to another one, to a new line, or to Hidden. A
 * click hides a piece or shows it again, and the arrow keys move the focused one the same ways.
 */
export function LineEditor<Item extends string>({
  label,
  lines,
  hidden,
  about,
  firstMovable = 1,
  onMove,
  onToggle,
  onRaise,
  menu,
}: {
  label: string;
  lines: Lines<Item>;
  hidden: readonly Item[];
  about(item: Item): About;
  /** The first line that can go above the one before it. A fixed piece keeps the lines before it in place. */
  firstMovable?: number;
  /** Puts a piece before another one on a line, or last. */
  onMove(item: Item, to: LineTarget, before: Item | undefined): void;
  onToggle(item: Item): void;
  /** Swaps a line with the one above. */
  onRaise(line: number): void;
  /** The choices for a piece on a line, in a menu at its right end. */
  menu?(item: Item, line: readonly Item[]): MenuItem[];
}) {
  const rootRef = useRef<HTMLFieldSetElement>(null);
  const [said, setSaid] = useState("");
  const allows = (item: Item, to: LineTarget) => !about(item).fixed || to === 0;
  const move = (item: Item, to: LineTarget, before: Item | undefined) => {
    onMove(item, to, before);
    setSaid(
      `${about(item).name} ${to === "hidden" ? "hidden" : to === "new" ? "moved to a new line" : `moved to line ${to + 1}`}.`,
    );
  };
  const targetOf = (line: string): LineTarget => (line === "new" || line === "hidden" ? line : Number(line));
  const { drag, onPointerDown, endsDrag } = useItemDrag(
    (item, line, before) => move(item as Item, targetOf(line), before as Item | undefined),
    (item, line) => allows(item as Item, targetOf(line)),
  );

  // The browser drops focus from a piece React moves to another line, so it gets it back.
  const focused = useRef<Item | undefined>(undefined);
  useLayoutEffect(() => {
    if (focused.current === undefined) return;
    rootRef.current?.querySelector<HTMLElement>(`[data-drag-id="${focused.current}"]`)?.focus();
    focused.current = undefined;
  });

  const moveWithKey = (item: Item, from: LineTarget, key: string): boolean => {
    const line = typeof from === "number" ? (lines[from] ?? []) : hidden;
    const index = line.indexOf(item);
    if (key === "ArrowLeft" || key === "ArrowRight") {
      const to = key === "ArrowLeft" ? index - 1 : index + 2;
      if (from !== "hidden" && to >= 0 && to <= line.length) move(item, from, line[to]);
      return true;
    }
    if (key !== "ArrowUp" && key !== "ArrowDown") return false;
    // Past the last line comes a new one, unless the piece already has that line to itself, then Hidden.
    const alone = from === lines.length - 1 && line.length === 1;
    const stops: LineTarget[] = [...lines.keys(), ...(alone ? [] : (["new"] as const)), "hidden"];
    const to = stops[stops.indexOf(from) + (key === "ArrowUp" ? -1 : 1)];
    if (to !== undefined && allows(item, to)) move(item, to, typeof to === "number" ? lines[to]?.[index] : undefined);
    return true;
  };

  const mark = <span className="line-editor-mark" aria-hidden="true" />;
  const piece = (item: Item, at: LineTarget): ReactNode => {
    const { name, icon, fixed } = about(item);
    const line = typeof at === "number" ? lines[at] : undefined;
    const button = (
      <button
        type="button"
        className={`line-editor-item${drag?.id === item ? " is-dragged" : ""}`}
        data-drag-id={item}
        data-tooltip={fixed ? "Always shown" : undefined}
        aria-label={fixed ? `${name}, always shown` : `${name}, ${at === "hidden" ? "show" : "hide"}`}
        aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown"
        onPointerDown={onPointerDown}
        onKeyDown={(event) => {
          if (event.altKey || event.ctrlKey || event.metaKey) return;
          focused.current = item;
          if (moveWithKey(item, at, event.key)) event.preventDefault();
          else focused.current = undefined;
        }}
        onClick={(event) => {
          if (endsDrag(event) || fixed) return;
          // Only a key press keeps its place; a pointer moves on.
          if (event.detail === 0) focused.current = item;
          onToggle(item);
          setSaid(`${name} ${at === "hidden" ? "shown" : "hidden"}.`);
        }}
      >
        <Icon name="grip" size={12} className="line-editor-grip" />
        {icon ? <Icon name={icon} size={13} /> : null}
        {name}
      </button>
    );
    return menu && line ? (
      <span className={`line-editor-chip${drag?.id === item ? " is-dragged" : ""}`}>
        {button}
        <MenuButton
          className="line-editor-more"
          label={`${name} look`}
          tooltip="Box and size"
          icon="chevronDown"
          size="xs"
          items={() => menu(item, line)}
        />
      </span>
    ) : (
      button
    );
  };
  const over = (line: LineTarget) => (drag?.line === String(line) ? " is-over" : "");

  return (
    <fieldset className="line-editor" ref={rootRef} data-drag-root aria-label={label}>
      {lines.map((line, at) => (
        <div key={line.join()} className={`line-editor-line${over(at)}`} data-drop-line={at}>
          <span className="line-editor-label">Line {at + 1}</span>
          <div className="line-editor-items">
            {line.map((item) => (
              <Fragment key={item}>
                {over(at) && drag?.before === item ? mark : null}
                {piece(item, at)}
              </Fragment>
            ))}
            {over(at) && drag?.before === undefined ? mark : null}
          </div>
          {at >= firstMovable ? (
            <IconButton
              className="line-editor-raise"
              label={`Move line ${at + 1} up`}
              icon="arrowUp"
              size="xs"
              onClick={() => onRaise(at)}
            />
          ) : null}
        </div>
      ))}
      <div className={`line-editor-line is-new${over("new")}`} data-drop-line="new">
        <Icon name="plus" size={13} />
        Drop here for a new line
      </div>
      <div className={`line-editor-line is-hidden${over("hidden")}`} data-drop-line="hidden">
        <span className="line-editor-label">Hidden</span>
        <div className="line-editor-items">
          {hidden.map((item) => (
            <Fragment key={item}>{piece(item, "hidden")}</Fragment>
          ))}
          {hidden.length === 0 ? <span className="line-editor-empty">Nothing hidden</span> : null}
        </div>
      </div>
      <p className="sr-only" aria-live="polite">
        {said}
      </p>
    </fieldset>
  );
}
