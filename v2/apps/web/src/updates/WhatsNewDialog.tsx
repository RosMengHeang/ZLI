import type { WhatsNew } from "@zli-v2/contracts";
import { useEffect, useId, useMemo, useRef, useState } from "react";

import { openExternalLink } from "../review/links.js";
import type { ZliBridge } from "../runtime/bridge.js";
import { Button } from "../ui/Button.js";
import { Dialog } from "../ui/Dialog.js";
import { ZliLogo } from "../ui/ZliLogo.js";
import { type ReleaseChange, readReleaseNotes } from "./releaseNotes.js";
import "./whatsNew.css";

function ChangeGroup({ title, changes }: { title: string; changes: ReleaseChange[] }) {
  const id = useId();
  if (changes.length === 0) return null;
  return (
    <section className="whats-new-group" aria-labelledby={id}>
      <h3 id={id}>{title}</h3>
      <ul>
        {changes.map((change) => (
          <li key={change.pullRequest?.url ?? change.html}>
            {/* biome-ignore lint/security/noDangerouslySetInnerHtml: readReleaseNotes returns sanitized HTML. */}
            <span className="whats-new-change" dangerouslySetInnerHTML={{ __html: change.html }} />
            {change.pullRequest ? (
              <a
                href={change.pullRequest.url}
                title={`By ${change.pullRequest.author}`}
                aria-label={`Pull request ${change.pullRequest.number} by ${change.pullRequest.author}`}
              >
                #{change.pullRequest.number}
              </a>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Release notes for the version ZLI just updated to. */
export function WhatsNewDialog({
  whatsNew,
  bridge,
  onOpenRelease,
  onClose,
}: {
  whatsNew: WhatsNew;
  bridge: ZliBridge | undefined;
  onOpenRelease(): void;
  onClose(): void;
}) {
  const [notice, setNotice] = useState<string>();
  const notesRef = useRef<HTMLDivElement>(null);
  const notes = useMemo(() => (whatsNew.notes ? readReleaseNotes(whatsNew.notes) : undefined), [whatsNew.notes]);
  const hasNotes = notes && (notes.improvements.length > 0 || notes.fixes.length > 0 || notes.rest !== "");

  // Links in the notes would otherwise navigate the app window away from ZLI.
  useEffect(() => {
    const container = notesRef.current;
    if (!container) return;
    const onClick = (event: MouseEvent) => {
      const anchor = (event.target as Element | null)?.closest?.("a[href]");
      if (!anchor || !container.contains(anchor)) return;
      event.preventDefault();
      const href = anchor.getAttribute("href") ?? "";
      if (/^https?:\/\//iu.test(href)) void openExternalLink(bridge, href).then(setNotice);
    };
    container.addEventListener("click", onClick);
    return () => container.removeEventListener("click", onClick);
  }, [bridge]);

  return (
    <Dialog
      label="What's new"
      title={
        <>
          <ZliLogo size={36} />
          <span>What's new in v{whatsNew.version}</span>
        </>
      }
      className="whats-new-dialog"
      scrimLabel="Close what's new"
      onClose={onClose}
    >
      <div className="dialog-body whats-new-body">
        {hasNotes ? (
          <div ref={notesRef} className="whats-new-notes">
            <ChangeGroup title="New and improved" changes={notes.improvements} />
            <ChangeGroup title="Fixes" changes={notes.fixes} />
            {notes.rest ? (
              <div
                className="file-md whats-new-rest"
                // biome-ignore lint/security/noDangerouslySetInnerHtml: readReleaseNotes returns sanitized HTML.
                dangerouslySetInnerHTML={{ __html: notes.rest }}
              />
            ) : null}
          </div>
        ) : (
          <p className="whats-new-empty">This release has no notes here. The release page lists what changed.</p>
        )}
        {notice ? (
          <p className="field-hint" role="alert">
            {notice}
          </p>
        ) : null}
      </div>
      <div className="dialog-footer">
        <Button icon="externalLink" onClick={onOpenRelease}>
          View on GitHub
        </Button>
        <Button variant="primary" onClick={onClose}>
          Done
        </Button>
      </div>
    </Dialog>
  );
}
