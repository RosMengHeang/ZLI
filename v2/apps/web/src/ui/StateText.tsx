import type { ReactNode } from "react";

import type { BadgeTone } from "./Badge.js";

/** A row's state as plain text, with no dot or fill. Only a problem is colored, so it stands out in a list. */
export function StateText({
  tone = "neutral",
  busy = false,
  title,
  children,
}: {
  tone?: BadgeTone;
  busy?: boolean;
  title?: string | undefined;
  children: ReactNode;
}) {
  return (
    <span className={`state-text is-${tone}`} title={title}>
      {busy ? <span className="spinner" aria-hidden="true" /> : null}
      {children}
    </span>
  );
}
