import type { ReactNode } from "react";

import { Icon, type IconName } from "./Icon.js";

export type BadgeTone = "neutral" | "info" | "warning" | "danger" | "success" | "working" | "new" | "quiet";

/** A short status pill: an optional dot or icon and a word on a soft fill. Only for real state, never for decoration. */
export function Badge({
  tone = "neutral",
  dot = false,
  icon,
  spinner = false,
  className,
  title,
  children,
}: {
  tone?: BadgeTone;
  dot?: boolean;
  icon?: IconName;
  spinner?: boolean;
  className?: string;
  title?: string;
  children: ReactNode;
}) {
  return (
    <span className={`badge badge-${tone}${className ? ` ${className}` : ""}`} title={title}>
      {spinner ? (
        <span className="spinner" aria-hidden="true" />
      ) : dot ? (
        <span className="dot" aria-hidden="true" />
      ) : icon ? (
        <Icon name={icon} size={12} />
      ) : null}
      <span className="badge-label">{children}</span>
    </span>
  );
}
