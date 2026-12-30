/** Why a buddy's chat leaves an agent out for now. */
export type LeftOutWhy = "sign-in" | "plan" | "start";

/** What happened to the agent, as the buddy says it. */
export function leftOutText(name: string, why: LeftOutWhy): string {
  if (why === "sign-in") return `${name} needs a new sign-in`;
  return why === "plan" ? `${name} says your plan does not cover this` : `${name} did not start`;
}

/** After this an agent is tried again, in case what was wrong with it is over. */
const LEFT_OUT_MS = 30 * 60_000;

/** The agents that just failed to run a buddy's chat, so the next chat starts on another one. */
export class LeftOut {
  private readonly entries = new Map<string, { why: LeftOutWhy; at: number }>();

  add(provider: string, why: LeftOutWhy, now: number): void {
    this.entries.set(provider, { why, at: now });
  }

  /** Undefined when the agent is not left out. */
  why(provider: string, now: number): LeftOutWhy | undefined {
    const entry = this.entries.get(provider);
    return entry && now - entry.at < LEFT_OUT_MS ? entry.why : undefined;
  }

  clear(provider: string): void {
    this.entries.delete(provider);
  }
}
