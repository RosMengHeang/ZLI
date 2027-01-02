import type { DesktopWarning } from "@zli-v2/contracts";
import { useEffect, useRef, useState } from "react";

import type { ZliBridge } from "../runtime/bridge.js";
import { Button } from "../ui/Button.js";
import { WarningDialog } from "../ui/WarningDialog.js";

/**
 * Questions from the desktop app itself, such as quitting while agents work or deleting a sandbox. The app asks in a
 * system dialog when this does not show the question in time, so this stays out of the lazily loaded dialogs.
 */
export function DesktopWarnings({ bridge }: { bridge: ZliBridge | undefined }) {
  const warnings = bridge?.warnings;
  const [warning, setWarning] = useState<DesktopWarning>();
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!warnings) return;
    // A question asked before the window loaded is still open, unless news of a later one came first.
    let takeCurrent = true;
    const off = warnings.onRequest((next) => {
      takeCurrent = false;
      setWarning(next);
    });
    void warnings
      .current()
      .then((current) => {
        if (takeCurrent) setWarning(current);
      })
      .catch(() => undefined);
    return () => {
      takeCurrent = false;
      off();
    };
  }, [warnings]);

  const requestId = warning?.requestId;
  useEffect(() => {
    if (requestId) void warnings?.shown(requestId).catch(() => undefined);
  }, [warnings, requestId]);

  if (!warnings || !warning) return null;
  const answer = (confirmed: boolean) => {
    setWarning(undefined);
    void warnings.answer({ requestId: warning.requestId, confirmed }).catch(() => undefined);
  };
  return (
    <WarningDialog
      key={warning.requestId}
      label={warning.confirmLabel}
      title={warning.title}
      detail={warning.message}
      tone={warning.tone}
      initialFocusRef={cancelRef}
      stacked
      actions={
        <>
          <Button ref={cancelRef} onClick={() => answer(false)}>
            Cancel
          </Button>
          <Button variant={warning.tone === "danger" ? "danger" : "primary"} onClick={() => answer(true)}>
            {warning.confirmLabel}
          </Button>
        </>
      }
      onClose={() => answer(false)}
    >
      {warning.note ? <code className="dialog-warning-note">{warning.note}</code> : null}
    </WarningDialog>
  );
}
