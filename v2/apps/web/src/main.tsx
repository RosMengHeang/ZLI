// First, before any module reads saved state or the bridge: a page framed for a machine adopts that machine's
// bridge from its parent page, then keeps its own storage.
import "./runtime/frameEntry.js";
// Before any module reads saved state: a page showing a remote machine keeps its own storage.
import "./runtime/machineStorage.js";

// Geist for text and Geist Mono for code, terminals, and paths. Both are variable, so every weight is one file.
import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
// The other fonts Settings > Appearance offers. A browser loads a font's files only once text uses it.
import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
import "@zli-v2/ui/tokens.css";

// This file stays tiny and asks for React and the view together, so the view's code, the largest part, arrives and
// compiles while React starts instead of after it.
const popOut = new URLSearchParams(window.location.search).get("view") === "mobile-device";
// rootView imports the same module, so it is the one that reports a load that failed.
void (popOut ? import("./mobile/MobileDeviceWindow.js") : import("./shell/AppShell.js")).catch(() => undefined);
void import("./start.js");
