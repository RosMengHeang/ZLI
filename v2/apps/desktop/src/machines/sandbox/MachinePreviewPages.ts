import { createHash } from "node:crypto";

import { MAX_RUN_PREVIEWS, type RemotePreviewPage, type RunPreview, WorktreeId } from "@zli-v2/contracts";

import type { RunPreviews } from "../../browser/RunPreviews.js";

/** One app page per machine, each shown by that machine's own page of the window. */
export class MachinePreviewPages {
  readonly #pages = new Map<string, RunPreview>();

  constructor(private readonly views: Pick<RunPreviews, "set" | "reload" | "closeAll">) {}

  show(machineId: string, page: RemotePreviewPage | undefined): void {
    if (!this.#pages.delete(machineId) && !page) return;
    if (page) {
      const { port, ...preview } = page;
      this.#pages.set(machineId, { ...preview, worktreeId: pageId(machineId, port) });
    }
    // A machine's page shows its app again when the person returns to it, so the one left longest can go.
    for (const oldest of this.#pages.keys()) {
      if (this.#pages.size <= MAX_RUN_PREVIEWS) break;
      this.#pages.delete(oldest);
    }
    this.views.set({ previews: [...this.#pages.values()] });
  }

  reload(machineId: string): void {
    const page = this.#pages.get(machineId);
    if (page) this.views.reload(page.worktreeId);
  }

  closeAll(): void {
    this.#pages.clear();
    this.views.closeAll();
  }
}

/** The same id for the same app every time, because the page's cookies are kept under it while ZLI runs. */
function pageId(machineId: string, port: number): RunPreview["worktreeId"] {
  const hex = createHash("sha256").update(`${machineId}\0${port}`).digest("hex");
  return WorktreeId.parse(
    `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`,
  );
}
