import type { ThreadActivityProjection } from "@zli-v2/contracts";
import { useEffect, useState } from "react";

import { BuddyAvatar, useAvatarMood } from "../teammates/BuddyAvatar.js";
import type { Buddy } from "../teammates/buddies.js";
import { Button } from "../ui/Button.js";
import { MenuButton, type MenuItem } from "../ui/Menu.js";
import { stepState, WorkingMatrix } from "../ui/WorkingMatrix.js";
import { type GuestMode, guestModeHint, guestModeLabel } from "./guestWork.js";
import { liveStepLabel } from "./liveStatus.js";
import { elapsedLabel } from "./WorkLog.js";

/** Someone in the chat, as the team bar, the speaker lines, and the live cards show them. */
export type RoomPerson = {
  id: string;
  name: string;
  /** The agent CLI, such as Codex, and the model when one was picked. */
  agent: string;
  provider: string;
  buddy: Buddy;
  status: string | undefined;
  /** The step running now, which reads as "reading src/app.ts". */
  step: ThreadActivityProjection | undefined;
  role: "host" | "guest" | "helper";
  /** A helper in a terminal has no messages to show here, only its own tile. */
  terminal?: boolean | undefined;
  /** How a guest was brought in: to ask, read-only, or to work on its own copy. */
  mode?: GuestMode | undefined;
};

export function PersonAvatar({ person, size = 22 }: { person: RoomPerson; size?: number }) {
  const mood = useAvatarMood(person.status, person.step !== undefined);
  return <BuddyAvatar buddy={person.buddy} mood={mood} size={size} provider={person.provider} name={person.name} />;
}

/** The line over a reply when more than one agent talks in the chat: who is speaking. */
export function RoomSpeaker({ person }: { person: RoomPerson }) {
  return (
    <div className="room-speaker">
      <PersonAvatar person={person} size={20} />
      <span className="room-speaker-name">{person.name}</span>
      <span className="room-speaker-agent">{person.agent}</span>
    </div>
  );
}

function liveText(person: RoomPerson): string {
  if (person.status === "waiting") return `${person.name} needs you`;
  if (person.status === "starting") return `${person.name} is joining`;
  if (person.terminal) return `${person.name} is working in its terminal`;
  if (person.step) return liveStepLabel(person.step);
  return `${person.name} is thinking`;
}

/** The mark that goes with those words. */
function liveState(person: RoomPerson) {
  if (person.status === "waiting" || person.status === "starting") return person.status;
  if (person.terminal) return "working";
  return person.step ? stepState(person.step.kind) : "thinking";
}

/**
 * A member at work, at the end of the chat. Guests answer in the chat when they finish; helpers work on their
 * own, so their card offers their chat.
 */
export function RoomLive({ person, onOpen }: { person: RoomPerson; onOpen?: (() => void) | undefined }) {
  const [startedAt] = useState(() => Date.now());
  const [now, setNow] = useState(startedAt);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);
  return (
    <div className={`room-live${person.status === "waiting" ? " is-waiting" : ""}`}>
      {/* Heard when it starts and when it needs the person, not for every step or second. */}
      <span className="sr-only" role="status">
        {person.status === "waiting" ? `${person.name} needs you` : `${person.name} is working`}
      </span>
      <PersonAvatar person={person} size={26} />
      <span className="room-live-copy">
        <span className="room-live-who">
          {person.name}
          <span className="room-live-role">{person.role === "helper" ? "sub-agent" : person.agent}</span>
        </span>
        <span className={`room-live-step${person.step ? "" : " shimmer-text"}`}>
          <WorkingMatrix state={liveState(person)} /> {liveText(person)}
        </span>
      </span>
      <span className="room-live-time">{elapsedLabel(now - startedAt)}</span>
      {onOpen ? (
        <Button variant="ghost" size="xs" onClick={onOpen}>
          Open
        </Button>
      ) : null}
    </div>
  );
}

/**
 * Who is in the chat, under the message box. The agents the person brought in share one button, and the
 * sub-agents this chat's agent started share another, marked as such: they report to that agent, not to the
 * person, so they never read as guests. Each button opens one menu with each member's actions under its name.
 * A row of chips would crowd out the folder and branch beside it.
 */
export function RoomBar({
  people,
  onBringIn,
  bringing,
  personItems,
}: {
  people: readonly RoomPerson[];
  /** Opens the menu of agents to bring in, from the button. Absent where agents cannot start from this chat. */
  onBringIn?: ((anchor: HTMLElement) => void) | undefined;
  /** The name of the agent on its way in. */
  bringing?: string | undefined;
  personItems(person: RoomPerson): MenuItem[];
}) {
  const host = people.find((person) => person.role === "host");
  const guests = people.filter((person) => person.role === "guest");
  const helpers = people.filter((person) => person.role === "helper");
  // Alone, the chat's agent needs no bar: Bring in sits in the message box's + menu.
  if (guests.length === 0 && helpers.length === 0 && !bringing) return null;
  return (
    <section className="room-bar" aria-label="Who is in this chat">
      {guests.length > 0 ? (
        <MembersButton
          members={guests}
          host={host}
          label={`Agents in this chat: ${names(guests)}`}
          personItems={personItems}
        />
      ) : null}
      {bringing ? (
        <span className="room-bar-joining shimmer-text" role="status">
          <WorkingMatrix state="starting" /> {bringing} is joining
        </span>
      ) : null}
      {onBringIn && guests.length > 0 ? (
        <Button
          className="room-bring"
          variant="ghost"
          size="xs"
          icon="plus"
          aria-label="Ask an agent"
          aria-haspopup="menu"
          tooltip="Add a buddy or an agent to this chat"
          onClick={(event) => onBringIn(event.currentTarget)}
        >
          <span className="room-bring-label">Bring in</span>
        </Button>
      ) : null}
      {helpers.length > 0 ? (
        <MembersButton
          members={helpers}
          host={host}
          label={`Sub-agents: ${names(helpers)}`}
          personItems={personItems}
        />
      ) : null}
    </section>
  );
}

const names = (members: readonly RoomPerson[]) => members.map((person) => person.name).join(", ");

/** One button for a group of members: their faces, then the name and its tag, or how many there are. */
function MembersButton({
  members,
  host,
  label,
  personItems,
}: {
  members: readonly RoomPerson[];
  host: RoomPerson | undefined;
  label: string;
  personItems(person: RoomPerson): MenuItem[];
}) {
  const helpers = members[0]?.role === "helper";
  const single = members.length === 1 ? members[0] : undefined;
  const tooltip = single
    ? `${[single.name, personRole(single, host)].filter(Boolean).join(", ")}. ${single.mode ? guestModeHint[single.mode] : single.agent}`
    : helpers
      ? `${names(members)}. Sub-agents ${host?.name ?? "this chat's agent"} started. They report to it, not to you`
      : `${names(members)}. Message, open, stop, or remove them`;
  return (
    <MenuButton
      className={`room-members${helpers ? " is-helpers" : ""}`}
      label={label}
      tooltip={tooltip}
      icon="chevronDown"
      size="xs"
      items={() =>
        members.flatMap((person): MenuItem[] => [
          { heading: [person.name, personRole(person, host), person.agent].filter(Boolean).join(" · ") },
          ...personItems(person),
        ])
      }
    >
      <span className="room-faces" aria-hidden="true">
        {members.slice(0, 3).map((person) => (
          <span key={person.id} className="room-face">
            <PersonAvatar person={person} size={16} />
          </span>
        ))}
      </span>
      {single ? (
        <>
          <span className="room-person-name">{single.name}</span>
          {single.mode ? (
            <span className={`room-person-mode is-${single.mode}`}>{guestModeLabel[single.mode]}</span>
          ) : helpers ? (
            <span className="room-person-mode is-helper">Sub-agent</span>
          ) : null}
        </>
      ) : (
        <>
          <span className="room-members-count">
            {members.length}
            {helpers ? <span className="room-members-noun"> sub-agents</span> : null}
          </span>
          <span className="sr-only">{names(members)}</span>
        </>
      )}
    </MenuButton>
  );
}

/** How a member takes part, in words: the mode it was brought in with, or which agent here started it. */
function personRole(person: RoomPerson, host: RoomPerson | undefined): string {
  if (person.role === "helper") return host ? `sub-agent of ${host.name}` : "sub-agent";
  if (person.mode === "work") return "Work on a copy";
  if (person.mode === "ask") return "Ask, read only";
  return "";
}
