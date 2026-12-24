import { readdir, realpath } from "node:fs/promises";
import { join } from "node:path";

/** Where Droid keeps its `.factory` folder: the person's home, and `accountsDir` holds one home per saved login. */
export type DroidHomes = { userHome: string; accountsDir: string };

/**
 * The folders Droid saves screenshots and recordings in, as real paths. Only the capture folder: the rest of
 * `.factory` holds logins and sessions. Read each time, as logins come and go.
 */
export async function droidCaptureDirs(homes: DroidHomes): Promise<string[]> {
  const logins = await readdir(homes.accountsDir).catch(() => []);
  const dirs = [homes.userHome, ...logins.map((login) => join(homes.accountsDir, login))].map((home) =>
    realpath(join(home, ".factory", "temp", "capture")).catch(() => undefined),
  );
  return (await Promise.all(dirs)).filter((dir) => dir !== undefined);
}
