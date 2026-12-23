import { Button } from "../ui/Button.js";

/** A change picked during a reply: what it is, when it takes effect, and the way to have it at once. */
export function SwitchLine({
  text,
  detail,
  running = false,
  failed = false,
  blocked,
  onNow,
  onCancel,
}: {
  text: string;
  detail?: string | undefined;
  running?: boolean;
  /** It did not work, and waits for the person to try again or drop it. */
  failed?: boolean;
  /** Why it cannot happen now. */
  blocked?: string | undefined;
  onNow(): void;
  onCancel(): void;
}) {
  return (
    <section className="switch-line" aria-label="Waiting change">
      <div className="tray-head">
        <p className="switch-line-text" role={failed ? "alert" : "status"}>
          {text}
        </p>
        {running ? null : (
          <>
            <Button size="xs" variant="ghost" onClick={onCancel}>
              Cancel
            </Button>
            <Button size="xs" disabled={blocked !== undefined} onClick={onNow}>
              {failed ? "Try again" : "Switch now"}
            </Button>
          </>
        )}
      </div>
      {detail || (blocked && !running) ? (
        <p className="switch-line-detail">{[detail, running ? undefined : blocked].filter(Boolean).join(" ")}</p>
      ) : null}
    </section>
  );
}
