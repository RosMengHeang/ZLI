import { type ComponentType, createElement, lazy, type ReactElement, useEffect, useState } from "react";

export type LazyPane<Props extends object> = ((props: Props) => ReactElement | null) & { preload(): Promise<unknown> };

/** Code comes from the local disk, so it is nearly always here before this; only a slower load shows a fallback. */
const FALLBACK_AFTER_MS = 200;

/**
 * A component whose code loads on demand, as React's lazy does, without its cost: React keeps anything that showed
 * a Suspense fallback hidden for 300 ms, however soon its code arrives. This shows the component the moment its code
 * is here, and falls back to the Suspense boundary around it only when loading is slow or fails. `placeholder` holds
 * its place until then, for a component whose absence would move or uncover what is around it.
 */
export function lazyPane<Props extends object>(
  load: () => Promise<ComponentType<Props>>,
  placeholder?: (props: Props) => ReactElement,
): LazyPane<Props> {
  let ready: ComponentType<Props> | undefined;
  const preload = async () => {
    ready ??= await load();
    return ready;
  };
  const Suspending = lazy(async () => ({ default: await preload() }));
  function Pane(props: Props) {
    const [shown, setShown] = useState<"loading" | "ready" | "suspending">(ready ? "ready" : "loading");
    useEffect(() => {
      if (shown !== "loading") return;
      let active = true;
      // Never away from a state already chosen: swapping the component under an open pane would lose its state.
      const settle = (next: "ready" | "suspending") => {
        if (active) setShown((current) => (current === "loading" ? next : current));
      };
      const timer = setTimeout(() => settle("suspending"), FALLBACK_AFTER_MS);
      preload().then(
        () => settle("ready"),
        () => settle("suspending"),
      );
      return () => {
        active = false;
        clearTimeout(timer);
      };
    }, [shown]);
    if (shown === "suspending") return createElement<Props>(Suspending, props);
    if (shown === "ready" && ready) return createElement(ready, props);
    return placeholder?.(props) ?? null;
  }
  return Object.assign(Pane, { preload });
}
