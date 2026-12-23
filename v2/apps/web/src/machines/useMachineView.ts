import type { MachineView } from "@zli-v2/contracts";
import { useEffect, useState } from "react";

import type { MachineBridge } from "../runtime/bridge.js";

/** The machines and their states, kept current by the main process. */
export function useMachineView(machine: MachineBridge | undefined): MachineView | undefined {
  const [view, setView] = useState<MachineView>();
  useEffect(() => {
    if (!machine) return;
    let live = true;
    void machine.view().then(
      (next) => {
        if (live) setView(next);
      },
      () => undefined,
    );
    const off = machine.onView((next) => setView(next));
    return () => {
      live = false;
      off();
    };
  }, [machine]);
  return view;
}

/** Whether a failed action only means the person said no in the system dialog, which needs no error on screen. */
export function wasCancelled(message: string): boolean {
  return /\bwas cancelled\.$/u.test(message);
}
