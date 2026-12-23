import { type ComponentProps, Suspense } from "react";

import { lazyPane } from "../ui/lazyPane.js";
import type { TerminalView as TerminalViewComponent } from "./TerminalView.js";

type Props = ComponentProps<typeof TerminalViewComponent>;

const placeholder = ({ className = "terminal-output" }: Props) => <div className={className} aria-busy="true" />;
const TerminalView = lazyPane(() => import("./TerminalView.js").then((module) => module.TerminalView), placeholder);

/** Loads xterm the first time a terminal is shown, keeping it out of the startup bundle. */
export function LazyTerminalView(props: Props) {
  return (
    <Suspense fallback={placeholder(props)}>
      <TerminalView {...props} />
    </Suspense>
  );
}
