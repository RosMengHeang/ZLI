import { type PointerEvent as ReactPointerEvent, useEffect, useRef, useState } from "react";

/** The dragged item, the line it is over, and the item it would go before there. Without one it would go last. */
export type ItemDrag = { id: string; line?: string; before?: string | undefined };

/** How far the pointer moves before a press becomes a drag. */
const START_PX = 5;
/** How far outside a line a drop still counts. */
const REACH_PX = 40;

/**
 * Drags items marked `data-drag-id` along and between the lines marked `data-drop-line`, inside the element marked
 * `data-drag-root`. `allows` says which lines take an item. Escape puts the item back.
 */
export function useItemDrag(
  onDrop: (id: string, line: string, before: string | undefined) => void,
  allows: (id: string, line: string) => boolean,
) {
  const [drag, setDrag] = useState<ItemDrag>();
  const latest = useRef(onDrop);
  latest.current = onDrop;
  const allowed = useRef(allows);
  allowed.current = allows;
  const stop = useRef<(() => void) | undefined>(undefined);
  /** The release ends in a click on the item; that one click is not a press on it. */
  const justDragged = useRef(false);
  useEffect(() => () => stop.current?.(), []);

  const onPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    justDragged.current = false;
    const target = event.target as HTMLElement;
    const item = target.closest<HTMLElement>("[data-drag-id]");
    const list = item?.closest<HTMLElement>("[data-drag-root]");
    const id = item?.dataset.dragId;
    if (!item || !list || !id || event.button !== 0) return;
    const { pointerId, clientX: startX, clientY: startY } = event;
    let ghost: HTMLElement | undefined;
    let offset = { x: 0, y: 0 };
    let now: ItemDrag = { id };

    const aim = (x: number, y: number): ItemDrag => {
      // The nearest line that takes it, so a drop just beside a line still lands on it.
      const near = [...list.querySelectorAll<HTMLElement>("[data-drop-line]")]
        .filter((node) => allowed.current(id, node.dataset.dropLine ?? ""))
        .map((node) => {
          const box = node.getBoundingClientRect();
          const dx = Math.max(box.left - x, x - box.right, 0);
          const dy = Math.max(box.top - y, y - box.bottom, 0);
          return { node, away: Math.hypot(dx, dy) };
        })
        .sort((left, right) => left.away - right.away)[0];
      if (!near || near.away > REACH_PX) return { id };
      const next = [...near.node.querySelectorAll<HTMLElement>("[data-drag-id]")].find((node) => {
        if (node.dataset.dragId === id) return false;
        const place = node.getBoundingClientRect();
        return y < place.top || (y <= place.bottom && x < place.left + place.width / 2);
      });
      return { id, line: near.node.dataset.dropLine ?? "", before: next?.dataset.dragId };
    };
    const move = (moved: PointerEvent) => {
      if (moved.pointerId !== pointerId) return;
      const { clientX: x, clientY: y } = moved;
      if (!ghost) {
        if (Math.hypot(x - startX, y - startY) < START_PX) return;
        const box = item.getBoundingClientRect();
        offset = { x: startX - box.left, y: startY - box.top };
        ghost = item.cloneNode(true) as HTMLElement;
        ghost.classList.add("drag-ghost");
        ghost.style.width = `${box.width}px`;
        ghost.removeAttribute("data-drag-id");
        ghost.setAttribute("aria-hidden", "true");
        document.body.append(ghost);
        document.body.classList.add("is-dragging-item");
      }
      ghost.style.transform = `translate(${x - offset.x}px, ${y - offset.y}px)`;
      const next = aim(x, y);
      if (next.line === now.line && next.before === now.before) return;
      now = next;
      setDrag(next);
    };
    const finish = (drop: boolean) => {
      const dragged = ghost !== undefined;
      stop.current?.();
      if (!dragged) return;
      justDragged.current = true;
      if (drop && now.line !== undefined) latest.current(id, now.line, now.before);
    };
    const up = (ended: PointerEvent) => {
      if (ended.pointerId === pointerId) finish(true);
    };
    const cancel = () => finish(false);
    const key = (pressed: KeyboardEvent) => {
      if (pressed.key !== "Escape" || !ghost) return;
      // Settings closes on Escape too; this press only ends the drag.
      pressed.preventDefault();
      pressed.stopImmediatePropagation();
      finish(false);
    };
    stop.current?.();
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("blur", cancel);
    window.addEventListener("keydown", key, true);
    stop.current = () => {
      stop.current = undefined;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("blur", cancel);
      window.removeEventListener("keydown", key, true);
      ghost?.remove();
      document.body.classList.remove("is-dragging-item");
      setDrag(undefined);
    };
  };

  /** Whether this click is only the end of a drag. A key press has no `detail`, so it always counts. */
  const endsDrag = (event: { detail: number }) => {
    const own = justDragged.current && event.detail > 0;
    justDragged.current = false;
    return own;
  };
  return { drag, onPointerDown, endsDrag };
}
