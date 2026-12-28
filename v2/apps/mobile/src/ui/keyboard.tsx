import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Keyboard, Platform } from "react-native";
import { SafeAreaInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";

/** No system bar is this tall, so a bottom inset past it has the keyboard in it. */
const TALLEST_BAR = 100;

/**
 * Keeps the keyboard out of the bottom inset. Some Android hosts, Expo Go among them, add the keyboard's height to it.
 * Screens already end where the keyboard starts, so the space was taken twice and a chat had none left.
 */
export function KeyboardFreeInsets({ children }: { children: ReactNode }) {
  const insets = useSafeAreaInsets();
  const bar = useRef(0);
  if (insets.bottom <= TALLEST_BAR) bar.current = insets.bottom;
  const bottom = bar.current;
  const value = useMemo(
    () => ({ top: insets.top, right: insets.right, bottom, left: insets.left }),
    [insets.top, insets.right, insets.left, bottom],
  );
  return <SafeAreaInsetsContext.Provider value={value}>{children}</SafeAreaInsetsContext.Provider>;
}

export function useKeyboardOpen(): boolean {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    setOpen(Keyboard.isVisible());
    // Android only says so once the keyboard has moved.
    const ios = Platform.OS === "ios";
    const show = Keyboard.addListener(ios ? "keyboardWillShow" : "keyboardDidShow", () => setOpen(true));
    const hide = Keyboard.addListener(ios ? "keyboardWillHide" : "keyboardDidHide", () => setOpen(false));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);
  return open;
}
