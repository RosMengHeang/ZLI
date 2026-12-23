import * as z from "zod";

export const MoveId = z.string().uuid();
export type MoveId = z.infer<typeof MoveId>;

/**
 * On a chat that is moving or has moved. `waiting`: its agent finishes the current turn first, and messages sent
 * meanwhile wait and go along. `locked` and `departed`: it takes no messages here.
 */
export const ThreadMove = z.object({
  moveId: MoveId,
  state: z.enum(["waiting", "locked", "departed"]),
  machineId: z.string().min(1).max(200),
  machineLabel: z.string().min(1).max(200),
});
export type ThreadMove = z.infer<typeof ThreadMove>;
