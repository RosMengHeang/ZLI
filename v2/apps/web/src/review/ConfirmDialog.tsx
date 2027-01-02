import { type KeyboardEvent, type ReactNode, useRef } from "react";

import { Button } from "../ui/Button.js";
import { Dialog } from "../ui/Dialog.js";
import { WarningDialog } from "../ui/WarningDialog.js";

/** Asks before something that cannot be taken back, such as discarding edits or dropping a stash. */
export function ConfirmDialog({
  label,
  title,
  detail,
  confirmLabel,
  confirmVariant = "danger",
  tone = "danger",
  busy = false,
  problem,
  stacked = false,
  onConfirm,
  onCancel,
}: {
  label: string;
  title: string;
  detail: ReactNode;
  confirmLabel: string;
  /** "primary" when nothing is lost by confirming, which also drops the warning shape. */
  confirmVariant?: "danger" | "primary";
  /** "caution" when confirming stops work but deletes nothing. */
  tone?: "danger" | "caution";
  busy?: boolean;
  /** Why confirming did not go through, shown under the text. */
  problem?: string | undefined;
  /** For a dialog opened from inside another dialog, a panel, or a chat. */
  stacked?: boolean;
  onConfirm(): void;
  onCancel(): void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const closeOnEscape = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape" && !busy) onCancel();
  };
  const close = () => {
    if (!busy) onCancel();
  };
  const text = problem ? (
    <>
      {detail}
      <span className="dialog-problem" role="alert">
        {problem}
      </span>
    </>
  ) : (
    detail
  );
  const actions = (
    <>
      <Button ref={cancelRef} disabled={busy} onClick={onCancel}>
        Cancel
      </Button>
      <Button variant={tone === "caution" ? "primary" : confirmVariant} loading={busy} onClick={onConfirm}>
        {confirmLabel}
      </Button>
    </>
  );
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: Escape from anywhere inside the dialog closes it.
    <div onKeyDown={closeOnEscape}>
      {confirmVariant === "danger" ? (
        <WarningDialog
          label={label}
          title={title}
          detail={text}
          tone={tone}
          stacked={stacked}
          initialFocusRef={cancelRef}
          actions={actions}
          onClose={close}
        />
      ) : (
        <Dialog
          label={label}
          size="sm"
          title={title}
          subtitle={text}
          stacked={stacked}
          scrimLabel="Cancel"
          showClose={false}
          initialFocusRef={cancelRef}
          onClose={close}
        >
          <div className="dialog-footer">{actions}</div>
        </Dialog>
      )}
    </div>
  );
}
