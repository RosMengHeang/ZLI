import { type RefObject, useCallback, useEffect, useState } from "react";

import { Icon } from "../ui/Icon.js";
import { type CapturedSelection, captureSelectionQuote, type ChatQuote } from "./citations.js";

const TOOLBAR_GAP = 8;
const VIEWPORT_MARGIN = 12;

/**
 * Floating frosted-glass toolbar shown above text selected in a chat or side chat. Offers Cite (for the
 * current composer) and optionally a second target (Side chat from the main chat, or To chat from the side chat).
 */
export function SelectionToolbar({
  containerRef,
  onCite,
  onSideChat,
  citeLabel = "Cite",
  sideChatLabel = "Side chat",
}: {
  containerRef: RefObject<HTMLElement | null>;
  onCite(quote: ChatQuote): void;
  onSideChat?: ((quote: ChatQuote) => void) | undefined;
  citeLabel?: string | undefined;
  sideChatLabel?: string | undefined;
}) {
  const [captured, setCaptured] = useState<CapturedSelection>();

  const refresh = useCallback(() => {
    setCaptured(captureSelectionQuote(containerRef.current));
  }, [containerRef]);

  useEffect(() => {
    const onPointerOrKey = () => {
      // Wait a frame so the browser finishes updating window.getSelection().
      window.requestAnimationFrame(refresh);
    };
    const onSelectionChange = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) setCaptured(undefined);
    };
    const onScroll = (event: Event) => {
      if (event.target === containerRef.current) setCaptured(undefined);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setCaptured(undefined);
    };

    document.addEventListener("mouseup", onPointerOrKey);
    document.addEventListener("keyup", onPointerOrKey);
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    document.addEventListener("selectionchange", onSelectionChange);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mouseup", onPointerOrKey);
      document.removeEventListener("keyup", onPointerOrKey);
      document.removeEventListener("scroll", onScroll, { capture: true });
      document.removeEventListener("selectionchange", onSelectionChange);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [containerRef, refresh]);

  if (!captured) return null;

  const centerX = captured.rect.left + captured.rect.width / 2;
  const clampedX =
    typeof window !== "undefined"
      ? Math.max(VIEWPORT_MARGIN + 72, Math.min(window.innerWidth - VIEWPORT_MARGIN - 72, centerX))
      : centerX;
  const placeBelow = captured.rect.top < 52;
  const top = placeBelow ? captured.rect.bottom + TOOLBAR_GAP : captured.rect.top - TOOLBAR_GAP;

  const act = (handler: (quote: ChatQuote) => void) => {
    const quote = captured.quote;
    setCaptured(undefined);
    window.getSelection()?.removeAllRanges();
    handler(quote);
  };

  return (
    <div
      className={`selection-toolbar zli-glass${placeBelow ? " is-below" : ""}`}
      role="toolbar"
      aria-label="Selection actions"
      style={{ top: `${Math.round(top)}px`, left: `${Math.round(clampedX)}px` }}
      onMouseDown={(event) => {
        // Keep the browser selection intact while clicking a toolbar button.
        event.preventDefault();
      }}
    >
      <button type="button" className="selection-toolbar-btn" onClick={() => act(onCite)}>
        <Icon name="annotate" size={12} aria-hidden="true" />
        <span>{citeLabel}</span>
      </button>
      {onSideChat ? (
        <>
          <span className="selection-toolbar-sep" aria-hidden="true" />
          <button type="button" className="selection-toolbar-btn" onClick={() => act(onSideChat)}>
            <Icon name="message" size={12} aria-hidden="true" />
            <span>{sideChatLabel}</span>
          </button>
        </>
      ) : null}
    </div>
  );
}
