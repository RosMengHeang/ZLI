import { promises as fs } from "node:fs";

import { DEFAULT_USAGE_SETTINGS, UsageSettings } from "@zli-v2/contracts";

import { writeFileAtomic } from "../browser-tool/browserTool.js";

/** The Usage page's settings, kept in one JSON file in ZLI's data folder. */
export class UsageSettingsStore {
  private settings: UsageSettings | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly path: string) {}

  async read(): Promise<UsageSettings> {
    if (this.settings) return this.settings;
    try {
      const parsed = UsageSettings.safeParse(JSON.parse(await fs.readFile(this.path, "utf8")));
      this.settings = parsed.success ? parsed.data : DEFAULT_USAGE_SETTINGS;
    } catch {
      this.settings = DEFAULT_USAGE_SETTINGS;
    }
    return this.settings;
  }

  save(next: UsageSettings): Promise<UsageSettings> {
    const given = UsageSettings.parse(next);
    const write = this.queue.then(async () => {
      // An older window does not know these two and sends the rest, which must not turn anything back on.
      const { offFolders, excludedAgents } = await this.read();
      const settings: UsageSettings = {
        ...(offFolders ? { offFolders } : {}),
        ...(excludedAgents ? { excludedAgents } : {}),
        ...given,
      };
      await writeFileAtomic(this.path, `${JSON.stringify(settings, null, 2)}\n`);
      this.settings = settings;
      return settings;
    });
    this.queue = write.catch(() => undefined);
    return write;
  }
}
