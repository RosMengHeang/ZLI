import type { BuddyProjection } from "@zli-v2/contracts";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";

import { BuddyAvatar } from "../teammates/BuddyAvatar.js";
import { lookOf } from "../teammates/pixelBuddies.js";
import { cx, IconButton } from "../ui/Button.js";
import { Icon } from "../ui/Icon.js";
import { ProviderMark } from "../ui/ProviderMark.js";
import type { dockPanelProps } from "../ui/StepDock.js";

export type RequestPosition = { index: number; total: number; onPrevious(): void; onNext(): void };

export type RequestAsker = {
  provider: string;
  buddy?: Pick<BuddyProjection, "buddyId" | "name" | "color" | "look" | "image"> | undefined;
};

/** The chat that asks, when the card shows outside of it, and what the Primary would answer. */
export type AskingChat = { title: string; onOpen(): void; advice?: string };

/**
 * Who asks, what for, and paging between open requests: the top line of a request card. A card with tabs has them at
 * the top, so there the line goes in front of the buttons.
 */
export function RequestHead({
  id,
  asker,
  title,
  position,
  chat,
  inFoot,
}: {
  chat?: AskingChat | undefined;
  inFoot?: boolean;
  id: string;
  asker: RequestAsker;
  title: ReactNode;
  position: RequestPosition | undefined;
}) {
  const { buddy, provider } = asker;
  const head = (
    <header className={cx("chat-request-head", inFoot && "is-foot")}>
      <span className="chat-request-mark" aria-hidden="true">
        {buddy ? (
          <BuddyAvatar buddy={buddy.color} look={lookOf(buddy)} image={buddy.image} size={24} />
        ) : (
          <ProviderMark provider={provider} size={18} />
        )}
      </span>
      <p id={id} className="chat-request-title">
        {chat ? (
          <button type="button" className="chat-request-chat" title="Open chat" onClick={chat.onOpen}>
            {chat.title}
          </button>
        ) : null}
        {title}
      </p>
      {position ? (
        <span className="chat-request-pager">
          <IconButton
            label="Previous request"
            icon="chevronLeft"
            size="sm"
            iconSize={14}
            data-page="previous"
            onClick={position.onPrevious}
          />
          <span className="chat-request-count">
            {position.index + 1} of {position.total}
          </span>
          <IconButton
            label="Next request"
            icon="chevronRight"
            size="sm"
            iconSize={14}
            data-page="next"
            onClick={position.onNext}
          />
        </span>
      ) : null}
    </header>
  );
  if (!chat?.advice) return head;
  return (
    <>
      {head}
      <p className="chat-request-note is-advice">{chat.advice}</p>
    </>
  );
}

/** The height of the line under a scrolling middle, and the least of the middle worth scrolling on its own. */
const EXTENT_HEIGHT = 28;
const LEAST_BODY = 100;
/** The answers stay in reach only while at least two lines of what they answer show above them. */
const LEAST_PINNED = 48;

/** The height a chat tile leaves above its message box, where the card grows upward and could lose its own top. */
function heightInChat(card: HTMLElement): number | undefined {
  const slot = card.closest<HTMLElement>(".chat-slot");
  const inner = card.closest<HTMLElement>(".chat-slot-inner");
  const dock = slot?.closest<HTMLElement>(".chat-dock");
  const chat = dock?.closest<HTMLElement>(".chat-view");
  if (!slot || !inner || !dock || !chat) return undefined;
  // The message box and whatever shares the slot, such as an error under the card, keep their height.
  const taken = dock.offsetHeight - slot.offsetHeight + inner.offsetHeight - card.offsetHeight;
  return chat.clientHeight - taken - 8;
}

/**
 * The middle of the card, what is being decided, and the answers under it. The middle is always whole: when it is
 * taller than its space it scrolls, and fades out above a chevron until the end is reached.
 * In a tile too short for that, the card scrolls as one piece, with the answers held at its foot when they fit there
 * without covering the request.
 */
export function RequestBody({
  label,
  lines,
  answers,
  panel,
  children,
}: {
  /** What ties the middle to the tab it shows. */
  panel?: ReturnType<typeof dockPanelProps> | undefined;
  /** Names the scroll area. Leave it out when the content has its own controls to reach by keyboard. */
  label?: string;
  lines?: number;
  answers: ReactNode;
  children: ReactNode;
}) {
  const area = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const extent = useRef<HTMLDivElement>(null);
  const foot = useRef<HTMLDivElement>(null);
  const [scrolls, setScrolls] = useState(false);
  const [below, setBelow] = useState(false);
  const [cramped, setCramped] = useState(false);
  const [open, setOpen] = useState(false);
  // Opening helps only where the tile has height to give.
  const [grows, setGrows] = useState(true);
  const measure = () => {
    const body = area.current;
    const card = body?.closest<HTMLElement>(".chat-request");
    if (!body || !card) return;
    const scroller = card.classList.contains("is-cramped") ? card : body;
    setScrolls(scroller.scrollHeight > scroller.clientHeight + 1);
    setBelow(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop > 2);
  };
  const fit = () => {
    const body = area.current;
    const card = body?.closest<HTMLElement>(".chat-request");
    const height = card ? heightInChat(card) : undefined;
    if (!body || !card || height === undefined) return;
    const rest = card.scrollHeight - body.offsetHeight - (extent.current?.offsetHeight ?? 0);
    const room = height - rest;
    const fits = (content.current?.offsetHeight ?? 0) < room;
    const own = fits ? room : room - EXTENT_HEIGHT;
    const tight = !fits && own < LEAST_BODY;
    card.style.setProperty("--request-height", `${height}px`);
    card.style.setProperty("--request-room", `${own}px`);
    const answersHeight = foot.current?.offsetHeight ?? 0;
    card.style.setProperty("--request-answers", `${answersHeight}px`);
    card.classList.toggle("is-cramped", tight);
    card.classList.toggle(
      "is-pinned",
      tight && height - body.offsetTop - answersHeight - EXTENT_HEIGHT >= LEAST_PINNED,
    );
    setCramped(tight);
    if (!body.classList.contains("is-open")) setGrows(body.offsetHeight < own);
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: measured again when its space changes.
  useLayoutEffect(measure, [open, cramped]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: measuring only reads the elements through their refs.
  useLayoutEffect(() => {
    const card = area.current?.closest<HTMLElement>(".chat-request");
    if (!card) return;
    card.addEventListener("scroll", measure, { passive: true });
    if (typeof ResizeObserver === "undefined") return () => card.removeEventListener("scroll", measure);
    const observer = new ResizeObserver(() => {
      fit();
      measure();
    });
    for (const element of [content.current, foot.current, card.closest(".chat-dock"), card.closest(".chat-view")])
      if (element) observer.observe(element);
    return () => {
      card.removeEventListener("scroll", measure);
      observer.disconnect();
    };
  }, []);
  return (
    <>
      <div
        ref={area}
        className={cx("chat-request-body", open && "is-open")}
        onScroll={measure}
        {...panel}
        {...(label && scrolls && !cramped ? { role: "region", "aria-label": label, tabIndex: 0 } : {})}
      >
        <div ref={content}>{children}</div>
      </div>
      {(cramped ? below : scrolls || open) ? (
        <div ref={extent} className={cx("chat-request-extent", below && "is-below")}>
          {cramped || !(grows || open) ? (
            below ? (
              <Icon name="chevronDown" size={14} />
            ) : null
          ) : (
            <IconButton
              label={open ? "Show less" : lines && lines > 1 ? `Show all ${lines} lines` : "Show all"}
              icon={open ? "chevronUp" : "chevronDown"}
              size="sm"
              iconSize={14}
              aria-expanded={open}
              onClick={() => setOpen(!open)}
            />
          )}
        </div>
      ) : null}
      <div ref={foot} className="chat-request-answers">
        {answers}
      </div>
    </>
  );
}
