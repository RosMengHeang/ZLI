import { type ReactNode, type RefObject, useId, useLayoutEffect, useRef } from "react";

import { Dialog } from "./Dialog.js";
import { warningShape } from "./warningShape.js";

const TRIANGLE = "M9 2.2 16.4 15.4H1.6Z";

/**
 * A small dialog that stops the person before something is lost. The warning icon sits in its own piece, cut from the
 * bottom left corner, so the question keeps one clean left edge. Only for warnings: the shape itself says "check this".
 */
export function WarningDialog({
  label,
  title,
  detail,
  tone = "danger",
  initialFocusRef,
  stacked = false,
  actions,
  onClose,
  children,
}: {
  label: string;
  title: ReactNode;
  detail: ReactNode;
  /** "danger" when something is deleted or lost, "caution" when work only stops. */
  tone?: "danger" | "caution";
  initialFocusRef: RefObject<HTMLElement | null>;
  stacked?: boolean;
  /** The buttons, the safe one first. */
  actions: ReactNode;
  onClose(): void;
  children?: ReactNode;
}) {
  return (
    <Dialog
      label={label}
      size="sm"
      className={`dialog-warning is-${tone}`}
      scrimLabel="Cancel"
      initialFocusRef={initialFocusRef}
      stacked={stacked}
      onClose={onClose}
    >
      <WarningBackdrop />
      <div className="dialog-warning-panel">
        <header className="dialog-header">
          <div>
            <h2 className="dialog-title">{title}</h2>
            <p className="dialog-subtitle">{detail}</p>
          </div>
        </header>
        {children ? <div className="dialog-body">{children}</div> : null}
      </div>
      <div className="dialog-footer">{actions}</div>
      <WarningMark />
    </Dialog>
  );
}

/** The two pieces behind the content, redrawn whenever the dialog changes size. */
function WarningBackdrop() {
  const ref = useRef<SVGSVGElement>(null);
  const body = useRef<SVGPathElement>(null);
  const mark = useRef<SVGPathElement>(null);
  const rim = `warning-rim-${useId().replace(/\W/gu, "")}`;

  useLayoutEffect(() => {
    const dialog = ref.current?.parentElement;
    if (!dialog) return;
    const draw = () => {
      // offsetWidth ignores the entrance's scale, which getBoundingClientRect would include.
      if (!dialog.offsetWidth || !dialog.offsetHeight) return;
      const shape = warningShape(dialog.offsetWidth, dialog.offsetHeight);
      body.current?.setAttribute("d", shape.body);
      mark.current?.setAttribute("d", shape.mark);
    };
    draw();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(draw);
    observer.observe(dialog);
    return () => observer.disconnect();
  }, []);

  return (
    <svg ref={ref} className="dialog-warning-shape" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={rim} x1="0" y1="0" x2="0" y2="1">
          <stop className="dialog-warning-rim-top" offset="0" />
          <stop className="dialog-warning-rim" offset=".25" />
        </linearGradient>
      </defs>
      <path ref={body} stroke={`url(#${rim})`} />
      <path ref={mark} stroke={`url(#${rim})`} />
    </svg>
  );
}

/** Drawn here because the icon set has no solid triangle with the mark cut out of it. */
function WarningMark() {
  return (
    <svg className="dialog-warning-mark" viewBox="0 0 18 18" aria-hidden="true" focusable="false">
      <path className="dialog-warning-ring" d={TRIANGLE} />
      <path className="dialog-warning-ring" d={TRIANGLE} />
      <path d={TRIANGLE} fill="currentColor" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
      <path className="dialog-warning-bang" d="M9 6.6v4M9 13.3v.01" />
    </svg>
  );
}
