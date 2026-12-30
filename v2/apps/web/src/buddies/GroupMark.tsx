import type { BuddyProjection, RuntimeProjection } from "@zli-v2/contracts";
import type { CSSProperties } from "react";

import { BuddyAvatar } from "../teammates/BuddyAvatar.js";
import { lookOf } from "../teammates/pixelBuddies.js";
import { buddyStatus, statusMood } from "./BuddiesPane.js";

/**
 * Where each member stands, back to front: left, top and size, as parts of the mark. The last one stands in front.
 * Heads stay clear, so every face and its flag can be seen.
 */
const PLACES: readonly (readonly (readonly [left: number, top: number, size: number])[])[] = [
  [],
  [[0.1, 0.1, 0.8]],
  [
    [0, 0.06, 0.66],
    [0.34, 0.26, 0.7],
  ],
  [
    [-0.02, 0.02, 0.6],
    [0.42, 0.02, 0.6],
    [0.17, 0.3, 0.68],
  ],
  [
    [0.02, -0.02, 0.54],
    [0.44, -0.02, 0.54],
    [-0.06, 0.32, 0.6],
    [0.4, 0.34, 0.64],
  ],
  [
    [0.24, -0.1, 0.52],
    [-0.08, 0.08, 0.52],
    [0.56, 0.08, 0.52],
    [0.04, 0.38, 0.58],
    [0.38, 0.4, 0.62],
  ],
];
const MOST = PLACES.length - 1;

/**
 * A group, drawn as its members standing together, the lead in front. Up to five are drawn and the rest counted. It
 * takes the same square whatever the count, and each face keeps its own mood.
 */
export function GroupMark({
  members,
  leadId,
  projection,
  size = 42,
}: {
  members: readonly BuddyProjection[];
  leadId?: string | undefined;
  /** Given, each face moves with what that member is doing. */
  projection?: RuntimeProjection;
  size?: number;
}) {
  const lead = members.find((buddy) => buddy.buddyId === leadId) ?? members[0];
  const shown = (lead ? [lead, ...members.filter((buddy) => buddy !== lead)] : []).slice(0, MOST).reverse();
  const places = PLACES[shown.length] ?? [];
  const more = members.length - shown.length;
  return (
    <span className="group-mark" style={{ "--mark": `${size}px` } as CSSProperties} aria-hidden="true">
      {shown.map((buddy, index) => {
        const [left, top, scale] = places[index] ?? [0, 0, 1];
        // Whole pixels, so the pixel bodies stay sharp.
        const face = Math.round(size * scale);
        return (
          <span
            key={buddy.buddyId}
            className="group-mark-face"
            data-buddy={buddy.buddyId}
            style={
              {
                left: Math.round(size * left),
                top: Math.round(size * top),
                "--dot": `${Math.min(8, Math.max(5, Math.round(face * 0.24)))}px`,
              } as CSSProperties
            }
          >
            <BuddyAvatar
              buddy={buddy.color}
              look={lookOf(buddy)}
              image={buddy.image}
              size={face}
              mood={projection ? statusMood(buddyStatus(buddy, projection)) : "idle"}
            />
          </span>
        );
      })}
      {members.length === 0 ? <VacantBuddy size={12 * Math.max(1, Math.round(size / 21))} /> : null}
      {more > 0 ? <span className="group-mark-more">+{more}</span> : null}
    </span>
  );
}

/** The outline of a buddy with nobody in it, for a group with no members. Drawn on 12 pixels, so sizes go by 12. */
function VacantBuddy({ size }: { size: number }) {
  return (
    <svg
      className="group-mark-vacant"
      viewBox="0 0 12 12"
      width={size}
      height={size}
      shapeRendering="crispEdges"
      aria-hidden="true"
    >
      <path
        fill="currentColor"
        fillRule="evenodd"
        d="M1 0h2v1h1v1h4V1h1V0h2v3h1v7h-1v1h-1v1H2v-1H1v-1H0V3h1zM2 1v2H1v7h1v1h8v-1h1V3h-1V1H9v1H8v1H4V2H3V1z"
      />
    </svg>
  );
}
