/** The variables an AppImage's launcher points into the mounted image. */
const LAUNCHER_PATHS = ["PATH", "LD_LIBRARY_PATH", "XDG_DATA_DIRS", "GSETTINGS_SCHEMA_DIR"];

/**
 * Takes the mounted AppImage back out of the environment, which agents, terminals, and editors inherit. With it in,
 * they load the image's libraries in place of the system's, and `zli` on PATH is the app rather than the agent tool.
 * APPIMAGE stays, because updates replace the file it names.
 */
export function leaveAppImage(env: Record<string, string | undefined>): void {
  const mount = env.APPDIR;
  if (!env.APPIMAGE || !mount) return;
  for (const name of LAUNCHER_PATHS) {
    const value = env[name];
    if (value === undefined) continue;
    const kept = value.split(":").filter((entry) => entry !== mount && !entry.startsWith(`${mount}/`));
    if (kept.some(Boolean)) env[name] = kept.join(":");
    else delete env[name];
  }
}
