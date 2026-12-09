import * as Clipboard from "expo-clipboard";
import { useCallback, useEffect, useState } from "react";

/** Copies text and remembers which thing was copied for a moment, so its button can say "Copied". */
export function useCopy(): { copied: string | undefined; copy: (text: string, key: string) => void } {
  const [copied, setCopied] = useState<string>();
  useEffect(() => {
    if (copied === undefined) return undefined;
    const timer = setTimeout(() => setCopied(undefined), 1_500);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = useCallback((text: string, key: string) => {
    void Clipboard.setStringAsync(text)
      .then(() => setCopied(key))
      .catch(() => {});
  }, []);
  return { copied, copy };
}
