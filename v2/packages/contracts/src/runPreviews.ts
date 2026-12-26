import * as z from "zod";

import { BrowserBounds } from "./browser.js";
import { parseDevServerUrl } from "./devServers.js";
import { WorktreeId } from "./ids.js";

export const MAX_RUN_PREVIEWS = 4;

/** One run's app, drawn over the window at `bounds`. */
export const RunPreview = z.object({
  worktreeId: WorktreeId,
  url: z
    .string()
    .refine(
      (value) => parseDevServerUrl(value)?.url === value.replace(/\?.*$/u, ""),
      "Previews open local addresses only.",
    ),
  bounds: BrowserBounds,
  /** The page is laid out at this width and scaled to fit the bounds. */
  pageWidth: z.number().int().min(320).max(1_920),
  /** A hidden preview keeps its page, for while a dialog covers it. */
  visible: z.boolean(),
});
export type RunPreview = z.infer<typeof RunPreview>;

/** Every preview on screen. One missing from the list is closed. */
export const RunPreviewsInput = z.object({ previews: z.array(RunPreview).max(MAX_RUN_PREVIEWS) });
export type RunPreviewsInput = z.infer<typeof RunPreviewsInput>;

export const RunPreviewReloadInput = z.object({ worktreeId: WorktreeId });
export const FreePortsInput = z.object({ count: z.number().int().min(1).max(MAX_RUN_PREVIEWS) });
export const FreePorts = z.array(z.number().int().min(1).max(65_535)).max(MAX_RUN_PREVIEWS);
