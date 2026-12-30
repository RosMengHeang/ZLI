// Metro replaces this with the value at build time. The app has no Node types.
declare const process: { env: { EXPO_PUBLIC_ZLI_DEMO?: string } };

const flag = process.env.EXPO_PUBLIC_ZLI_DEMO;

/** The demo with a chat in every state, from `lib/demoStates.ts`. */
export const demoStates = flag === "states";

/**
 * Runs the app against the demo desktop in `lib/demoDesktop.ts` instead of a paired one. CI sets it to
 * build the screenshot preview; a build for people must never set it.
 */
export const demoMode = flag === "1" || demoStates;
