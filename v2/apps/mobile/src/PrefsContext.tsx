import * as SecureStore from "expo-secure-store";
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useState } from "react";

import { latestWrite } from "./lib/latestWrite.js";
import { DEFAULT_PREFS, type Prefs, parsePrefs } from "./lib/prefs.js";

const PREFS_KEY = "zli.remote.prefs.v1";
const SEEN_KEY = "zli.remote.buddySeen.v1";

const savePrefs = latestWrite((prefs: Prefs) => SecureStore.setItemAsync(PREFS_KEY, JSON.stringify(prefs)));

let initialPrefs: Promise<Prefs> | undefined;
function loadPrefs(): Promise<Prefs> {
  initialPrefs ??= SecureStore.getItemAsync(PREFS_KEY).then(parsePrefs);
  return initialPrefs;
}

// Push registration and lock-screen notices can run before React has hydrated the settings.
let contentOverride: Prefs["notificationContent"] | undefined;
export async function notificationContent(): Promise<Prefs["notificationContent"]> {
  const stored = await loadPrefs().catch(() => undefined);
  return contentOverride ?? stored?.notificationContent ?? "off";
}

let alertsOverride: Prefs["alerts"] | undefined;
export async function alertChoices(): Promise<Prefs["alerts"]> {
  const stored = await loadPrefs().catch(() => undefined);
  return alertsOverride ?? stored?.alerts ?? DEFAULT_PREFS.alerts;
}

/** When the person last had each buddy chat open, by buddy id, so the list can mark new replies. */
export type BuddySeen = Readonly<Record<string, string>>;

type PrefsValue = {
  prefs: Prefs;
  setPref: <K extends keyof Prefs>(key: K, value: Prefs[K]) => void;
  buddySeen: BuddySeen;
  markBuddySeen: (buddyId: string, at: string) => void;
};

const PrefsContext = createContext<PrefsValue>({
  prefs: DEFAULT_PREFS,
  setPref: () => {},
  buddySeen: {},
  markBuddySeen: () => {},
});

/** Apart from the rest, because everything with a color reads it and would redraw for any other setting. */
const ThemeChoice = createContext<Pick<Prefs, "theme" | "darkTheme">>(DEFAULT_PREFS);

function parseSeen(raw: string | null): BuddySeen {
  if (!raw) return {};
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object") return {};
    return Object.fromEntries(
      Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
    );
  } catch {
    return {};
  }
}

export function PrefsProvider({ children }: { children: ReactNode }) {
  const [prefs, setPrefs] = useState<Prefs>(DEFAULT_PREFS);
  const [buddySeen, setBuddySeen] = useState<BuddySeen>({});
  useEffect(() => {
    void loadPrefs()
      .then((stored) =>
        setPrefs({
          ...stored,
          notificationContent: contentOverride ?? stored.notificationContent,
          alerts: alertsOverride ?? stored.alerts,
        }),
      )
      .catch(() => {});
    void SecureStore.getItemAsync(SEEN_KEY)
      .then((raw) => setBuddySeen((current) => ({ ...parseSeen(raw), ...current })))
      .catch(() => {});
  }, []);
  const setPref = useCallback(<K extends keyof Prefs>(key: K, value: Prefs[K]) => {
    if (key === "notificationContent") contentOverride = value as Prefs["notificationContent"];
    if (key === "alerts") alertsOverride = value as Prefs["alerts"];
    setPrefs((current) => {
      const next = { ...current, [key]: value };
      savePrefs(next);
      return next;
    });
  }, []);
  const markBuddySeen = useCallback((buddyId: string, at: string) => {
    setBuddySeen((current) => {
      const previous = current[buddyId];
      if (previous !== undefined && Date.parse(previous) >= Date.parse(at)) return current;
      const next = { ...current, [buddyId]: at };
      void SecureStore.setItemAsync(SEEN_KEY, JSON.stringify(next)).catch(() => {});
      return next;
    });
  }, []);
  const value = useMemo(
    () => ({ prefs, setPref, buddySeen, markBuddySeen }),
    [prefs, setPref, buddySeen, markBuddySeen],
  );
  const { theme, darkTheme } = prefs;
  const themeChoice = useMemo(() => ({ theme, darkTheme }), [theme, darkTheme]);
  return (
    <PrefsContext.Provider value={value}>
      <ThemeChoice.Provider value={themeChoice}>{children}</ThemeChoice.Provider>
    </PrefsContext.Provider>
  );
}

export function useThemeChoice(): Pick<Prefs, "theme" | "darkTheme"> {
  return useContext(ThemeChoice);
}

export function usePrefs(): PrefsValue {
  return useContext(PrefsContext);
}
