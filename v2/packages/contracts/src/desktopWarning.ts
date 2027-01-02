import * as z from "zod";

/** A question from the main process about something that stops work or deletes it, shown in the window. */
export const DesktopWarning = z.object({
  requestId: z.string().uuid(),
  /** "danger" when something is deleted, "caution" when work only stops. */
  tone: z.enum(["danger", "caution"]),
  title: z.string().min(1).max(1_000),
  message: z.string().min(1).max(2_000),
  /** What it acts on, in monospace: a machine's ID or the command run on a host. */
  note: z.string().min(1).max(4_000).optional(),
  confirmLabel: z.string().min(1).max(100),
});
export type DesktopWarning = z.infer<typeof DesktopWarning>;

export const DesktopWarningShown = z.object({ requestId: z.string().uuid() });
export type DesktopWarningShown = z.infer<typeof DesktopWarningShown>;

export const DesktopWarningAnswer = z.object({ requestId: z.string().uuid(), confirmed: z.boolean() });
export type DesktopWarningAnswer = z.infer<typeof DesktopWarningAnswer>;
