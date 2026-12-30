import type { ZliBridge } from "../runtime/bridge.js";

/**
 * The desktop draws one browser page at a time over the whole window, and its hide call hides every page.
 * Each pane that can show a page takes a place here and the newest place decides, so a pane that goes away
 * hands the page back to the one under it instead of leaving it hidden behind a blank pane.
 */
type Place = { show: (() => void) | undefined };
type Stack = { places: Place[]; shown: boolean };

const stacks = new WeakMap<ZliBridge, Stack>();

export type NativeViewPlace = {
  /** True while this pane decides what the window shows. */
  leading(): boolean;
  /** Sets how this pane shows its page, or undefined for no page; applied at once while this pane leads. */
  want(show: (() => void) | undefined): void;
  /** Puts the window back the way the leading pane wants it, after a page was shown outside this place. */
  settle(): void;
  release(): void;
};

export function takeNativeViewPlace(bridge: ZliBridge): NativeViewPlace {
  let stack = stacks.get(bridge);
  if (!stack) {
    stack = { places: [], shown: true };
    stacks.set(bridge, stack);
  }
  const owned = stack;
  const place: Place = { show: undefined };
  owned.places.push(place);
  const apply = () => {
    const top = owned.places.at(-1);
    if (top?.show) {
      owned.shown = true;
      top.show();
      return;
    }
    if (!owned.shown) return;
    owned.shown = false;
    void bridge.browser.hide().catch(() => undefined);
  };
  return {
    leading: () => owned.places.at(-1) === place,
    want(show) {
      place.show = show;
      if (owned.places.at(-1) === place) apply();
    },
    settle() {
      owned.shown = true;
      apply();
    },
    release() {
      const index = owned.places.indexOf(place);
      if (index === -1) return;
      owned.places.splice(index, 1);
      place.show = undefined;
      // The desktop shows a restored tab by itself, so `shown` can be false with a page still up.
      owned.shown = true;
      apply();
    },
  };
}
