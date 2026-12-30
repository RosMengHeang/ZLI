import { chatsWaiting } from "@zli-v2/client-runtime";
import { needsYou, type RuntimeProjection } from "@zli-v2/contracts";

import { BuddyGlyph } from "../ui/BuddyGlyph.js";
import "./teamView.css";

/**
 * Buddies in the sidebar menu: one line like the others, lit while a buddy page is open, with an amber count
 * when someone on the team needs the person, and a Beta tag while buddies are new. Groups and buddies are listed
 * on the Buddies page, not here.
 */
export function SidebarBuddies({
  projection,
  onOpen,
  active,
  icon = false,
  narrow = false,
  look = "",
}: {
  projection: RuntimeProjection | undefined;
  /** The buddy, group or team page open on the Buddies page, if it is open. */
  active?: string | undefined;
  /** Only its mark and count, beside other buttons. */
  icon?: boolean;
  /** Shares its line: no room for the Beta tag. */
  narrow?: boolean;
  /** Classes for its box and size. */
  look?: string;
  /** Opens the Buddies page. */
  onOpen(buddyId?: string): void;
}) {
  // Buddies are listed before any project is added: Primary can be talked to from the first launch.
  if (!projection) return null;
  const waiting = needsYou(projection).length + chatsWaiting(projection);
  return (
    <button
      type="button"
      className={`sidebar-nav-item sidebar-team${look}${active ? " is-active" : ""}`}
      aria-current={active ? "page" : undefined}
      aria-label={icon ? `Buddies${waiting > 0 ? `, ${waiting} need you` : ""}` : undefined}
      data-tooltip={icon ? "Buddies" : undefined}
      onClick={() => onOpen()}
    >
      <BuddyGlyph size={16} />
      {icon ? null : <span className="sidebar-nav-label">Buddies</span>}
      {icon || narrow ? null : (
        <span className="sidebar-beta" title="Buddies are new and still changing">
          Beta
        </span>
      )}
      {waiting > 0 ? (
        <span className="sidebar-nav-badge is-needs" title={`${waiting} need${waiting === 1 ? "s" : ""} you`}>
          {waiting}
        </span>
      ) : null}
    </button>
  );
}
