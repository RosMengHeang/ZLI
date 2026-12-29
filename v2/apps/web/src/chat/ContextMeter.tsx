import { type CSSProperties, useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { percent as sharePercent, type TokenRow } from "../shell/overview.js";
import { useAnchoredPlacement } from "../ui/anchoredPopup.js";
import { Button } from "../ui/Button.js";
import { type ContextUsage, cachedShare, cacheStatus, formatTokens } from "../usage/usage.js";
import { useCompactAction } from "./compactAction.js";

/** From this share of the window the ring turns amber, like the sidebar's plan rings. */
const WARN_AT = 80;
/** A full window turns the ring red. */
const FULL_AT = 100;
/** Time to move the pointer from the ring onto the popup before it closes. */
const LEAVE_DELAY_MS = 150;
/** The ring's radius in its 20 by 20 box. */
const RADIUS = 7.5;

/** What the whole conversation read and wrote, split the way providers report it. */
export type SessionUsage = { total: number; rows: readonly TokenRow[] };

/** Green, amber from 80%, red once the window is full. */
export function contextTone(percent: number): "ok" | "warn" | "full" {
  return percent >= FULL_AT ? "full" : percent >= WARN_AT ? "warn" : "ok";
}

/**
 * How full the context window was after the agent's last turn, as a small ring that fills with it. Hovering or
 * focusing the ring shows the popup; clicking keeps it open until Escape or a press outside it. The popup has the
 * share, the token counts, the last turn and the whole session, and "Compact now" when the chat can compact.
 * Without a reading from the agent the ring stays, empty, and the popup says so.
 */
export function ContextMeter({
  context,
  agentName,
  session,
  now = Date.now,
}: {
  context: ContextUsage | undefined;
  agentName: string;
  session?: SessionUsage | undefined;
  now?: () => number;
}) {
  const { tokens, window, turn } = context ?? {};
  const action = useCompactAction();
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const actionRef = useRef<HTMLButtonElement>(null);
  const leaveTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const quietFocus = useRef(false);
  const popupId = useId();
  const shown = open || pinned;
  const placement = useAnchoredPlacement(shown, triggerRef, popupRef, {
    prefer: "above",
    align: "end",
    gap: 8,
    edge: 8,
  });
  const share = window && tokens !== undefined ? Math.min(1, tokens / window) : undefined;
  const percent = share === undefined ? undefined : Math.round(share * 100);
  const tone = percent === undefined ? "ok" : contextTone(percent);
  const count = tokens === undefined ? undefined : formatTokens(tokens);
  const label =
    count === undefined
      ? "Context: no reading yet"
      : percent === undefined
        ? `Context: ${count} tokens`
        : `Context: ${percent}% used`;
  const tokensLine =
    count === undefined
      ? `No reading from ${agentName} yet.`
      : window
        ? `${count} of ${formatTokens(window)} tokens`
        : `${count} tokens`;
  // The popup is a dialog while it holds a button or stays pinned open; otherwise it only describes the ring.
  const interactive = !!action || pinned;
  const rows = turn
    ? ([
        ["Input", turn.input],
        ["Cached", turn.cached],
        ["Output", turn.output],
      ] as const)
    : [];
  const cached = turn ? cachedShare(turn) : undefined;
  // Read when the popup opens, which re-renders, so the minutes are current each time it shows.
  const cache = shown ? cacheStatus(context?.cacheExpiresAt, now()) : undefined;

  const cancelLeave = useCallback(() => {
    if (leaveTimer.current) clearTimeout(leaveTimer.current);
    leaveTimer.current = undefined;
  }, []);
  const leave = () => {
    cancelLeave();
    if (!action) {
      setOpen(false);
      return;
    }
    leaveTimer.current = setTimeout(() => setOpen(false), LEAVE_DELAY_MS);
  };
  useEffect(() => cancelLeave, [cancelLeave]);

  // A pinned popup closes on Escape or a press outside it, like a menu.
  useEffect(() => {
    if (!pinned) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setPinned(false);
      setOpen(false);
      // Focus goes back to the ring without opening the popup again.
      quietFocus.current = true;
      triggerRef.current?.focus();
      quietFocus.current = false;
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && (popupRef.current?.contains(target) || triggerRef.current?.contains(target))) return;
      setPinned(false);
      setOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [pinned]);

  useEffect(() => {
    if (pinned && action?.status === "ready") actionRef.current?.focus();
  }, [pinned, action?.status]);

  const compact = () => {
    action?.run();
    setPinned(false);
    setOpen(false);
  };

  return (
    <>
      <button
        ref={triggerRef}
        className={`composer-context is-${tone}`}
        type="button"
        aria-label={label}
        aria-describedby={shown && !interactive ? popupId : undefined}
        aria-expanded={pinned}
        aria-controls={pinned ? popupId : undefined}
        aria-haspopup="dialog"
        onPointerEnter={() => {
          cancelLeave();
          setOpen(true);
        }}
        onPointerLeave={() => {
          if (!pinned) leave();
        }}
        onFocus={() => {
          if (!quietFocus.current) setOpen(true);
        }}
        onBlur={() => {
          if (!pinned) setOpen(false);
        }}
        onClick={() => {
          if (pinned) setOpen(false);
          setPinned(!pinned);
        }}
      >
        <ContextRing share={share} />
        {count === undefined ? null : (
          <span className="context-meter-label">{percent === undefined ? count : `${percent}%`}</span>
        )}
      </button>
      {shown && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={popupRef}
              id={popupId}
              className={`context-popup zli-glass is-${tone}${interactive ? " is-interactive" : ""}`}
              role={interactive ? "dialog" : "tooltip"}
              {...(interactive ? { "aria-label": "Context" } : {})}
              onPointerEnter={cancelLeave}
              onPointerLeave={() => {
                if (!pinned) leave();
              }}
              style={placement ? { ...placement, maxHeight: undefined } : { left: 0, top: 0, visibility: "hidden" }}
            >
              <div className="context-popup-head">
                <span className="context-popup-title">Context</span>
                {count === undefined ? null : (
                  <span className="context-popup-percent">
                    {percent === undefined ? count : `${percent}%`}
                    <span className="context-popup-unit">{percent === undefined ? " tokens" : " used"}</span>
                  </span>
                )}
              </div>
              <p className="context-popup-tokens">{tokensLine}</p>
              {share !== undefined ? (
                <span
                  className="zli-ticks context-popup-ticks"
                  aria-hidden="true"
                  style={{ "--p": `${Math.round(share * 1000) / 10}%` } as CSSProperties}
                />
              ) : null}
              {rows.some(([, value]) => value !== undefined) ? (
                <>
                  <p className="context-popup-section">Last turn</p>
                  <dl className="context-popup-turn">
                    {rows.map(([name, value]) =>
                      value === undefined ? null : (
                        <div className="context-popup-row" key={name}>
                          <dt>{name}</dt>
                          <dd>
                            {formatTokens(value)}
                            {name === "Cached" && cached !== undefined ? ` · ${Math.round(cached * 100)}%` : ""}
                          </dd>
                        </div>
                      ),
                    )}
                  </dl>
                  {turn?.cacheMissed ? (
                    <p className="context-popup-note">
                      Most of this turn was sent without the prompt cache, so it used more of your plan's limit.
                    </p>
                  ) : null}
                </>
              ) : null}
              {session ? (
                <div className="context-popup-session">
                  <p className="context-popup-section">
                    <span>Session usage</span>
                    <span className="context-popup-total">{formatTokens(session.total)} tokens</span>
                  </p>
                  <dl className="context-popup-turn">
                    {session.rows.map((row) => (
                      <div className="context-popup-row" key={row.id}>
                        <dt>
                          <span className={`context-popup-dot is-${row.id}`} aria-hidden="true" />
                          {row.label}
                        </dt>
                        <dd>
                          {formatTokens(row.tokens)}
                          <span className="context-popup-share">{sharePercent(row.share)}</span>
                        </dd>
                      </div>
                    ))}
                  </dl>
                </div>
              ) : null}
              {cache?.warm ? (
                <p className="context-popup-cache">Prompt cache: {cache.minutesLeft} min left</p>
              ) : cache ? (
                <p className="context-popup-note">
                  Prompt cache expired. The next message rereads this thread at full price.
                </p>
              ) : null}
              {action ? (
                <div className="context-popup-compact">
                  <Button
                    ref={actionRef}
                    size="xs"
                    variant="secondary"
                    disabled={action.status !== "ready"}
                    loading={action.status === "compacting"}
                    onClick={compact}
                  >
                    {action.status === "compacting" ? "Compacting…" : "Compact now"}
                  </Button>
                  {action.note || action.autoAt !== undefined ? (
                    <p className="context-popup-cache">
                      {action.note ??
                        `Compacts by itself at ${Math.round((action.autoAt ?? 0) * 100)}% after a turn ends.`}
                    </p>
                  ) : null}
                </div>
              ) : null}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}

/** The share of the window as a ring: a grey track and a fill arc, empty when the window is unknown. */
function ContextRing({ share }: { share: number | undefined }) {
  const length = 2 * Math.PI * RADIUS;
  const filled = share === undefined ? 0 : share * length;
  return (
    <svg className="context-ring" viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
      <circle className="context-ring-off" cx="10" cy="10" r={RADIUS} />
      {share !== undefined && share > 0 ? (
        <circle
          className="context-ring-fill"
          cx="10"
          cy="10"
          r={RADIUS}
          data-fill={Math.round(share * 1000) / 1000}
          strokeDasharray={`${filled} ${length}`}
          transform="rotate(-90 10 10)"
        />
      ) : null}
    </svg>
  );
}
