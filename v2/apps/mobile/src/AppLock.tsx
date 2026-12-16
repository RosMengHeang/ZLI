import * as Biometrics from "expo-local-authentication";
import * as SecureStore from "expo-secure-store";
import { createContext, type ReactNode, useContext, useEffect, useState } from "react";
import { AppState, ScrollView } from "react-native";

import { createAppLock, type LockState } from "./lib/appLock.js";
import { usePalette } from "./theme.js";
import { EmptyState } from "./ui/components.js";

const key = "zli.appLock";
const options = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
const device = {
  read: () => SecureStore.getItemAsync(key, options),
  write: (value: string) => SecureStore.setItemAsync(key, value, options),
  async authenticate(promptMessage: string) {
    if ((await Biometrics.getEnrolledLevelAsync()) !== Biometrics.SecurityLevel.BIOMETRIC_STRONG) {
      throw new Error("Strong biometrics unavailable");
    }
    const result = await Biometrics.authenticateAsync({
      promptMessage,
      biometricsSecurityLevel: "strong",
      disableDeviceFallback: true,
      fallbackLabel: "",
    });
    return result.success;
  },
};

const Context = createContext<(LockState & { confirm: () => Promise<void> }) | null>(null);

export function useAppLock() {
  const lock = useContext(Context);
  if (!lock) throw new Error("App lock provider missing");
  return lock;
}

export function AppLock({ children }: { children: ReactNode }) {
  const palette = usePalette();
  const [active, setActive] = useState(AppState.currentState === "active");
  const [state, setState] = useState<LockState>({ status: "checking", busy: false });
  const [lock] = useState(() => createAppLock(device, setState));

  useEffect(() => {
    const listener = AppState.addEventListener("change", (next) => {
      setActive(next === "active");
      if (next === "background") lock.background();
    });
    setActive(AppState.currentState === "active");
    void lock.load();
    return () => listener.remove();
  }, [lock]);

  if (state.status === "off" || (state.status === "open" && active)) {
    return <Context.Provider value={{ ...state, confirm: lock.confirm }}>{children}</Context.Provider>;
  }
  return (
    <ScrollView style={{ backgroundColor: palette.canvas }} contentContainerStyle={{ flexGrow: 1 }}>
      {state.status === "unreadable" ? (
        <EmptyState
          title="Could not check app lock"
          message="Unlock your phone and try reading the saved setting again."
          action={{ label: "Try again", onPress: lock.load }}
        />
      ) : state.status === "checking" ? (
        <EmptyState busy title="Opening ZLI Remote" />
      ) : (
        <EmptyState
          icon="lock"
          title="ZLI Remote is locked"
          busy={state.busy}
          message={state.error}
          action={active && !state.busy ? { label: "Unlock", variant: "primary", onPress: lock.confirm } : undefined}
        />
      )}
    </ScrollView>
  );
}
