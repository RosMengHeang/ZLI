import {
  type CSSProperties,
  memo,
  type PointerEvent,
  type RefObject,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { promptLabel } from "./turns.js";

/** Below this many messages the whole chat is in reach by scrolling, so the rail stays away. */
export const RAIL_FROM = 3;

/** How far from the pointer, in pixels, a tick still grows. */
const REACH = 44;

/** Scrolls the log so the message sits near its top. */
export function scrollToTurn(log: HTMLElement, id: string): boolean {
  const target = [...log.querySelectorAll<HTMLElement>("[data-turn]")].find((element) => element.dataset.turn === id);
  if (!target) return false;
  const top = target.getBoundingClientRect().top - log.getBoundingClientRect().top + log.scrollTop - 16;
  log.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
  return true;
}

/** The message whose turn is in view: the last one that starts above the middle of the log. */
function turnInView(log: HTMLElement): string | undefined {
  const middle = log.getBoundingClientRect().top + log.clientHeight / 2;
  let current: string | undefined;
  for (const element of log.querySelectorAll<HTMLElement>("[data-turn]")) {
    if (element.getBoundingClientRect().top > middle && current) break;
    current = element.dataset.turn;
  }
  return current;
}

/** The start of a reply as one plain line, without the marks markdown puts around words. */
function replyLine(text: string | undefined): string {
  if (!text) return "";
  return text
    .replace(/```[\s\S]*?```/gu, " ")
    .replace(/[#*_`>|[\]]/gu, "")
    .replace(/\(https?:[^)]*\)/gu, "")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 220);
}

/**
 * A long chat at a glance: a tick down the left edge for each message the person sent, with the tick of the
 * turn in view lit. Ticks grow as the pointer comes near, like a dock. The tick under the pointer shows a
 * card with the message and the start of its reply; clicking it goes there.
 */
export const TurnRail = memo(function TurnRail({ prompts, logRef, reveal }: RailProps) {
  const [active, setActive] = useState<string>();
  const [pointer, setPointer] = useState<number>();
  const [shown, setShown] = useState<{ id: string; top: number }>();
  const marksRef = useRef<HTMLDivElement>(null);
  const count = prompts.length;

  useEffect(() => {
    const log = logRef.current;
    if (!log || count < RAIL_FROM) return;
    let frame = 0;
    const update = () => {
      frame = 0;
      setActive(turnInView(log));
    };
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    update();
    log.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      log.removeEventListener("scroll", onScroll);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [logRef, count]);

  // One set of handlers for every tick, so a tick redraws only when its own look changes.
  const actions = useMemo<TickActions>(
    () => ({
      show(element, id) {
        const box = marksRef.current?.getBoundingClientRect();
        const tick = element.getBoundingClientRect();
        setShown({ id, top: box ? tick.top + tick.height / 2 - box.top : 0 });
      },
      hide: () => setShown(undefined),
      go(element, id) {
        if (logRef.current && !scrollToTurn(logRef.current, id)) reveal?.(id);
        // Focus would hold the card open over the message the person just went to.
        element.blur();
      },
    }),
    [logRef, reveal],
  );

  if (count < RAIL_FROM) return null;

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const marks = marksRef.current;
    // Ticks are measured from the top of the list, so a scrolled list adds what is scrolled away.
    if (marks) setPointer(event.clientY - marks.getBoundingClientRect().top + marks.scrollTop);
  };

  const card = shown ? prompts.find((prompt) => prompt.id === shown.id) : undefined;
  const ticks = tickElements(marksRef.current, pointer);

  return (
    <nav className="turn-rail" aria-label="Messages in this chat">
      <div
        ref={marksRef}
        className="turn-rail-marks"
        onPointerMove={onPointerMove}
        onPointerLeave={() => {
          setPointer(undefined);
          setShown(undefined);
        }}
      >
        {prompts.map((prompt) => (
          <RailTick
            key={prompt.id}
            id={prompt.id}
            text={prompt.text}
            active={prompt.id === active}
            shown={prompt.id === shown?.id}
            near={nearness(ticks.get(prompt.id), pointer)}
            actions={actions}
          />
        ))}
      </div>
      {card && shown ? (
        // Keyed by message, so moving to another tick replays the card's short slide-in.
        <div className="turn-rail-card" key={card.id} style={{ top: shown.top }} aria-hidden="true">
          <span className="turn-rail-card-title">{promptLabel(card.text)}</span>
          {replyLine(card.reply) ? <span className="turn-rail-card-reply">{replyLine(card.reply)}</span> : null}
        </div>
      ) : null}
    </nav>
  );
}, samePrompts);

type TickActions = {
  show(element: HTMLElement, id: string): void;
  hide(): void;
  go(element: HTMLElement, id: string): void;
};

/** One message's tick. A long chat has thousands, so each skips redrawing unless its own state changed. */
const RailTick = memo(function RailTick({
  id,
  text,
  active,
  shown,
  near,
  actions,
}: {
  id: string;
  text: string;
  active: boolean;
  shown: boolean;
  near: number;
  actions: TickActions;
}) {
  return (
    <button
      type="button"
      className={`turn-rail-tick${active ? " is-active" : ""}${shown ? " is-shown" : ""}`}
      aria-current={active ? "true" : undefined}
      // Ticks out of reach keep the stylesheet's 0, so most of a long rail sets no style.
      style={near > 0 ? ({ "--near": near } as CSSProperties) : undefined}
      data-turn-id={id}
      onPointerEnter={(event) => actions.show(event.currentTarget, id)}
      onFocus={(event) => actions.show(event.currentTarget, id)}
      onBlur={actions.hide}
      onClick={(event) => actions.go(event.currentTarget, id)}
    >
      <span className="turn-rail-line" aria-hidden="true" />
      <span className="turn-rail-text sr-only">{promptLabel(text)}</span>
    </button>
  );
});

type RailProps = {
  prompts: readonly { id: string; text: string; reply?: string | undefined }[];
  logRef: RefObject<HTMLElement | null>;
  reveal?: (id: string) => void;
};

/**
 * The chat builds a new list on every update while a reply streams; the rail draws a tick per message, so it
 * redraws only when one of them changed.
 */
function samePrompts(previous: RailProps, next: RailProps): boolean {
  if (
    previous.logRef !== next.logRef ||
    previous.reveal !== next.reveal ||
    previous.prompts.length !== next.prompts.length
  )
    return false;
  return previous.prompts.every((prompt, index) => prompt === next.prompts[index]);
}

const NO_TICKS: ReadonlyMap<string, HTMLElement> = new Map();

/** The drawn ticks by message, read once per draw while the pointer is over the rail. */
function tickElements(box: HTMLElement | null, pointer: number | undefined): ReadonlyMap<string, HTMLElement> {
  if (pointer === undefined || !box) return NO_TICKS;
  const ticks = new Map<string, HTMLElement>();
  for (const element of box.querySelectorAll<HTMLElement>("[data-turn-id]"))
    if (element.dataset.turnId) ticks.set(element.dataset.turnId, element);
  return ticks;
}

/** How much a tick grows: 1 under the pointer, falling to 0 at REACH pixels away. */
function nearness(tick: HTMLElement | undefined, pointer: number | undefined): number {
  if (pointer === undefined || !tick) return 0;
  const middle = tick.offsetTop + tick.offsetHeight / 2;
  return Math.max(0, 1 - Math.abs(middle - pointer) / REACH);
}
