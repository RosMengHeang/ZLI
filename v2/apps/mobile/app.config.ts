import type { ConfigContext, ExpoConfig } from "expo/config";

/**
 * app.json, plus a switch for Expo Go. Builds and their updates take a fingerprint runtime version, so
 * an update only reaches builds with the same native code. Expo Go only opens updates whose runtime
 * version is its SDK, so publishing for it (`ZLI_EXPO_GO=1`) uses the SDK version instead.
 */
export default ({ config }: ConfigContext): ExpoConfig => {
  const base = config as ExpoConfig;
  return process.env.ZLI_EXPO_GO === "1" ? { ...base, runtimeVersion: { policy: "sdkVersion" } } : base;
};
