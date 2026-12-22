import { buddyPageSession } from "@zli-v2/client-runtime";
import { buddiesInOrder, primaryBuddy, type RuntimeProjection } from "@zli-v2/contracts";

/**
 * The page the Buddies view shows, as notifications name it. With no page picked, or the New group dialog over one,
 * that is the first group, else the first buddy, as in BuddiesPane.
 */
export function buddyPageOnScreen(projection: RuntimeProjection | undefined, view: string): string[] {
  if (!projection) return [];
  const picked = view === "primary" ? primaryBuddy(projection)?.buddyId : view;
  if (picked && picked !== "team" && picked !== "group:new") return [buddyPageSession(picked)];
  const group = projection.buddyGroups?.[0];
  const page = group ? `group:${group.groupId}` : buddiesInOrder(projection)[0]?.buddyId;
  return page ? [buddyPageSession(page)] : [];
}
