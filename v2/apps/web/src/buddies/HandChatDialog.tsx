import { buddiesInOrder, groupMembers, groupsOf, handChatText, type RuntimeProjection } from "@zli-v2/contracts";
import { type FormEvent, useRef, useState } from "react";

import { insertAtCaret, usePastedSecrets } from "../chat/PastedSecrets.js";
import { makeCommandId } from "../runtime/commandId.js";
import { Button } from "../ui/Button.js";
import { Dialog } from "../ui/Dialog.js";
import { Select } from "../ui/Field.js";
import { groupPageId } from "./Groups.js";
import { useRun } from "./useRun.js";

/**
 * Hands one of the person's chats to a buddy or a group. The buddy, or the group's lead, reads the chat with its
 * agent tools and goes on from there; the dialog then opens where it answers.
 */
export function HandChatDialog({
  projection,
  chat,
  onClose,
  onSent,
}: {
  projection: RuntimeProjection;
  chat: { id: string; title: string; project: string | undefined };
  onClose(): void;
  /** Opens the Buddies page the chat went to. */
  onSent(pageId: string): void;
}) {
  const [error, setError] = useState<string>();
  const run = useRun(setError);
  const buddies = buddiesInOrder(projection);
  // A paused group takes no messages, and one with no members left has nobody to read the chat.
  const groups = groupsOf(projection).filter((group) => !group.paused && groupMembers(projection, group).length > 0);
  const first = groups[0] ? groupPageId(groups[0].groupId) : (buddies[0]?.buddyId ?? "");
  const [to, setTo] = useState(first);
  const [note, setNote] = useState("");
  const noteBox = useRef<HTMLTextAreaElement>(null);
  const pastedSecrets = usePastedSecrets({
    projectId: undefined,
    box: noteBox,
    onText: (pasted) => setNote((current) => insertAtCaret(noteBox.current, current, pasted)),
  });
  const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!to) return;
    setBusy(true);
    // The Primary runs a chat itself until it is done. A terminal has no chat to run, so it is told about that one.
    const primary = buddies.find((buddy) => buddy.buddyId === to && buddy.role === "primary");
    if (primary && projection.threads.some((thread) => thread.threadId === chat.id)) {
      const goal = note.trim();
      const given = await run({ type: "buddies.manage.set", threadId: chat.id, ...(goal ? { goal } : {}) });
      setBusy(false);
      if (given) onSent(to);
      return;
    }
    const text = handChatText(chat, note);
    const group = groups.find((entry) => groupPageId(entry.groupId) === to);
    const ok = group
      ? await run({ type: "buddies.team.send", messageId: makeCommandId(), text, groupId: group.groupId })
      : await run({ type: "buddy.chat.send", buddyId: to, messageId: makeCommandId(), text });
    setBusy(false);
    if (ok) onSent(to);
  };
  return (
    <Dialog label={`Hand ${chat.title} to a buddy`} title="Hand this chat to a buddy" size="sm" onClose={onClose}>
      <form className="new-buddy-form" onSubmit={(event) => void submit(event)}>
        <div className="dialog-body new-buddy">
          <div className="new-buddy-field">
            <span className="new-buddy-label">To</span>
            <Select<string>
              label="To"
              value={to}
              disabled={buddies.length === 0}
              options={
                buddies.length === 0
                  ? [{ value: "", label: "Make a buddy first" }]
                  : [
                      ...groups.map((group) => ({
                        value: groupPageId(group.groupId),
                        label: group.name,
                        group: "Groups",
                        description: "Its lead reads the chat",
                      })),
                      ...buddies.map((buddy) => ({
                        value: buddy.buddyId,
                        label: buddy.name,
                        group: "Buddies",
                        ...(buddy.title ? { description: buddy.title } : {}),
                      })),
                    ]
              }
              onChange={setTo}
            />
          </div>
          <label className="new-buddy-field">
            <span className="new-buddy-label">What to do</span>
            <textarea
              ref={noteBox}
              onPaste={pastedSecrets.hold}
              className="input"
              rows={3}
              maxLength={1_000}
              value={note}
              placeholder="Carry on with what it was doing"
              onChange={(event) => setNote(event.target.value)}
            />
          </label>
          {pastedSecrets.notice}
          {error ? (
            <p className="inline-error" role="alert">
              {error}
            </p>
          ) : null}
        </div>
        <div className="dialog-footer">
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" loading={busy} disabled={!to}>
            Hand it over
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
