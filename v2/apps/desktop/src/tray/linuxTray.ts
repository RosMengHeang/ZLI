import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const askSessionBus = async (): Promise<string> => {
  const args = ["call", "--session", "--timeout", "1", "--dest", "org.freedesktop.DBus"];
  args.push("--object-path", "/org/freedesktop/DBus", "--method", "org.freedesktop.DBus.NameHasOwner");
  const { stdout } = await execFileAsync("gdbus", [...args, "org.kde.StatusNotifierWatcher"], { timeout: 1_500 });
  return stdout;
};

/**
 * Whether this Linux desktop shows tray icons. Electron cannot tell, and stock GNOME has no tray, so a window hidden
 * to one there would be out of reach. When the desktop cannot be asked, the tray is assumed to work.
 */
export async function linuxTrayShown(
  env: Record<string, string | undefined> = process.env,
  ask: () => Promise<string> = askSessionBus,
): Promise<boolean> {
  const answer = await ask().catch(() => "");
  if (!answer.includes("false")) return true;
  // X11 desktops other than GNOME also have the older tray, which Electron falls back to and no bus name reports.
  // XDG_SESSION_TYPE does not say: a desktop begun with startx is still a "tty" session.
  const isX11 = Boolean(env.DISPLAY) && !env.WAYLAND_DISPLAY;
  const desktop = env.XDG_CURRENT_DESKTOP ?? "";
  return isX11 && (!/gnome/iu.test(desktop) || /budgie|flashback/iu.test(desktop));
}
