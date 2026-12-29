import type { ReplacedRange } from "@zli-v2/client-runtime";
import * as SecureStore from "expo-secure-store";
import { useSyncExternalStore } from "react";

import { parseRanges, storeRanges } from "../lib/editMessage.js";
import { latestWrite } from "../lib/latestWrite.js";

const KEY = "zli.remote.replaced.v1";
const save = latestWrite((raw: string) => SecureStore.setItemAsync(KEY, raw));
const listeners = new Set<() => void>();
let ranges: readonly ReplacedRange[] = [];

void SecureStore.getItemAsync(KEY)
  .then((raw) => change([...parseRanges(raw), ...ranges]))
  .catch(() => {});

function change(next: readonly ReplacedRange[]): void {
  ranges = next;
  for (const listener of listeners) listener();
}

/** Remembers what the new version of an older message replaced. */
export function markReplaced(range: ReplacedRange): void {
  change([...ranges, range]);
  save(storeRanges(ranges));
}

export function useReplaced(): readonly ReplacedRange[] {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => ranges,
  );
}
