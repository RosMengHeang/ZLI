import type { RuntimeProjection } from "@zli-v2/contracts";
import { useEffect, useRef } from "react";

import { makeCommandId } from "../runtime/commandId.js";
import { updateAppSettings, useAppSettings } from "../settings/appSettings.js";
import { noteStarterAccess } from "./AccessOffer.js";
import { starterTeam } from "./team.js";
import { type Run, useRun } from "./useRun.js";

/**
 * Primary, Builder and Tester, Builder's work checked by Tester. Nothing is scheduled: routines start when the
 * person asks a buddy for one or adds one on its page. A name already taken (a buddy moved over from Settings, or
 * one the person made) is left as it is, so only the missing ones are made. Says whether any were.
 */
export async function startTeam(run: Run, taken: ReadonlySet<string> = new Set()): Promise<boolean> {
  const { buddies, handoff } = starterTeam(makeCommandId);
  const made = new Set<string>();
  for (const buddy of buddies) {
    if (taken.has(buddy.name.toLowerCase())) continue;
    if (await run({ type: "buddy.create", buddy })) made.add(buddy.buddyId);
  }
  if (!made.has(handoff.from) || !made.has(handoff.to)) return made.size > 0;
  await run({
    type: "buddy.handoff.set",
    buddyId: handoff.from,
    rule: { ruleId: handoff.ruleId, when: "finished", to: handoff.to, action: "check", maxRounds: 2, enabled: true },
  });
  return true;
}

/**
 * The team is there from the first run, for a new install and for someone updating from a version before buddies:
 * while there has never been a Primary, this makes the starter three (any not already there by name). A Primary
 * someone removed stays removed, since removed buddies stay in the projection as archived.
 */
export function useStarterTeam(projection: RuntimeProjection | undefined): void {
  const run = useRun(() => undefined);
  const started = useRef(false);
  const missing = projection !== undefined && !(projection.buddies ?? []).some((buddy) => buddy.role === "primary");
  useEffect(() => {
    if (!missing || !projection || started.current) return;
    started.current = true;
    const taken = new Set((projection.buddies ?? []).map((buddy) => buddy.name.toLowerCase()));
    void startTeam(run, taken).then((made) => {
      if (made) noteStarterAccess();
    });
  }, [missing, projection, run]);
}

/**
 * Teammates saved in Settings before buddies replaced them become buddies once, with their name, color, agent,
 * model and instructions. A buddy that already has the name, even a removed one, is left as it is.
 */
export function useTeammatesToBuddies(projection: RuntimeProjection | undefined): void {
  const { teammates } = useAppSettings();
  const run = useRun(() => undefined);
  const moving = useRef(false);
  const ready = projection !== undefined;
  useEffect(() => {
    if (!ready || !projection || teammates.length === 0 || moving.current) return;
    moving.current = true;
    void (async () => {
      const known = new Set((projection.buddies ?? []).map((buddy) => buddy.name.toLowerCase()));
      let moved = true;
      for (const teammate of teammates) {
        const name = teammate.name.slice(0, 24).trim();
        if (!name || known.has(name.toLowerCase())) continue;
        known.add(name.toLowerCase());
        const created = await run({
          type: "buddy.create",
          buddy: {
            buddyId: makeCommandId(),
            name,
            color: teammate.buddy,
            role: "buddy",
            engine: teammate.model
              ? { mode: "locked", provider: teammate.provider, model: teammate.model }
              : { mode: "prefer", provider: teammate.provider },
            ...(teammate.instructions ? { instructions: teammate.instructions } : {}),
            // "Same as the chat" was never a yes to full access. The Buddies page offers it.
            permissionMode: teammate.permissionMode ?? "supervised",
            maxActiveJobs: 2,
            handoffs: [],
          },
        });
        moved = moved && created;
      }
      if (moved) updateAppSettings((current) => ({ ...current, teammates: [] }));
      else moving.current = false;
    })();
  }, [ready, projection, teammates, run]);
}
