import { type BuddyProjection, FULL_ACCESS_WARNING } from "@zli-v2/contracts";
import { useState } from "react";

import { Button, IconButton } from "../ui/Button.js";
import { Icon } from "../ui/Icon.js";
import type { Run } from "./useRun.js";

const OFFERED_KEY = "zli.buddies.full-access-offered";
const STARTERS_KEY = "zli.buddies.starter-access-unread";

/** The starter buddies were made without anyone pressing a button, so the Buddies page says what they may do. */
export function noteStarterAccess(): void {
  try {
    window.localStorage.setItem(STARTERS_KEY, "1");
  } catch {
    // Storage can be unavailable; each buddy's Settings tab still shows its access and the warning.
  }
}

/** Says once that the starter buddies have full access, until the person closes it. */
export function StarterAccess({ team }: { team: readonly BuddyProjection[] }) {
  const [unread, setUnread] = useState(() => stored(STARTERS_KEY));
  if (!unread || !team.some((buddy) => buddy.permissionMode === "full-access")) return null;
  const close = () => {
    setUnread(false);
    try {
      window.localStorage.removeItem(STARTERS_KEY);
    } catch {
      // As above.
    }
  };
  return (
    <section className="banner banner-info access-offer" aria-label="What your buddies may do">
      <Icon name="lockOpen" size={14} />
      <div className="banner-message">
        <p>Your buddies start with full access. You can change it in each buddy's Settings.</p>
        <p className="access-offer-warning">{FULL_ACCESS_WARNING}</p>
      </div>
      <div className="banner-actions">
        <IconButton icon="x" size="sm" label="Close" onClick={close} />
      </div>
    </section>
  );
}

function stored(key: string): boolean {
  try {
    return window.localStorage.getItem(key) !== null;
  } catch {
    return false;
  }
}

/** "Builder", "Builder and Tester", or a count once the names would fill the strip. */
function names(buddies: readonly BuddyProjection[]): string {
  if (buddies.length > 3) return `${buddies.length} buddies`;
  const [last, ...rest] = buddies.map((buddy) => buddy.name).reverse();
  return rest.length > 0 ? `${rest.reverse().join(", ")} and ${last}` : (last ?? "");
}

/**
 * New buddies have full access; ones made before that keep Ask first, since ZLI cannot tell a choice from the old
 * default. This offers to move them all at once. Answered either way, it does not come back.
 */
export function AccessOffer({ team, run }: { team: readonly BuddyProjection[]; run: Run }) {
  const [offered, setOffered] = useState(() => stored(OFFERED_KEY));
  const [busy, setBusy] = useState(false);
  const asking = team.filter((buddy) => buddy.permissionMode === "supervised");
  if (offered || asking.length === 0) return null;
  const close = () => {
    setOffered(true);
    try {
      window.localStorage.setItem(OFFERED_KEY, "1");
    } catch {
      // Storage can be unavailable; the strip then stays closed only while this page is open.
    }
  };
  const raise = async () => {
    setBusy(true);
    let done = true;
    // Stops at the first one refused, so its error stays on the page and the strip can be used again.
    for (const buddy of asking)
      if (done)
        done = await run({
          type: "buddy.update",
          buddyId: buddy.buddyId,
          changes: { permissionMode: "full-access" },
        });
    setBusy(false);
    if (done) close();
  };
  const one = asking.length === 1;
  return (
    <section className="banner banner-info access-offer" aria-label="Full access for your buddies">
      <Icon name="lockOpen" size={14} />
      <div className="banner-message">
        <p>
          {names(asking)} {one ? "stops" : "stop"} to ask you before some steps.
        </p>
        <p className="access-offer-warning">{FULL_ACCESS_WARNING}</p>
      </div>
      <div className="banner-actions">
        <Button size="sm" variant="secondary" loading={busy} onClick={() => void raise()}>
          {one ? `Give ${names(asking)} full access` : "Give them all full access"}
        </Button>
        <IconButton icon="x" size="sm" label="Keep Ask first and close" onClick={close} />
      </div>
    </section>
  );
}
