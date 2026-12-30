import { machineChats } from "@zli-v2/client-runtime";
import type { RuntimeProjection } from "@zli-v2/contracts";
import { useMemo, useState } from "react";

import { customChatTitle } from "../sessions/chatTitles.js";
import { Button } from "../ui/Button.js";
import { Switch } from "../ui/Switch.js";
import type { Run } from "./useRun.js";

/** The Primary's offer to watch the person's chats, made once in its own chat. */
export function WatchOffer({ run }: { run: Run }) {
  const [busy, setBusy] = useState(false);
  const answer = async (yes: boolean) => {
    setBusy(true);
    // The offer goes only once watching is really on, so a failed try can be made again.
    if (!yes || (await run({ type: "buddies.watch.set", on: true }))) await run({ type: "buddies.watch.offered" });
    setBusy(false);
  };
  return (
    <>
      <div className="buddy-chat-say is-bubble">
        Want me to keep an eye on your chats? I'll tell you here when one finishes, fails or needs you.
      </div>
      <fieldset className="buddy-focus-answers" disabled={busy}>
        <legend className="sr-only">Watch your chats</legend>
        <Button size="sm" variant="primary" onClick={() => void answer(true)}>
          Yes, watch them
        </Button>
        <Button size="sm" onClick={() => void answer(false)}>
          Not now
        </Button>
      </fieldset>
    </>
  );
}

/** Watching on or off, the chats left out of it, and what the Primary does once a chat is done. */
export function WatchSettings({ projection, run }: { projection: RuntimeProjection; run: Run }) {
  const watch = projection.buddySettings?.watch;
  const follows = projection.follows ?? [];
  const names = useMemo(() => {
    const titles = new Map<string, string>();
    for (const chat of machineChats(projection)) {
      const chatId = chat.chatId ?? chat.threadId;
      const title = customChatTitle(chatId) ?? chat.title;
      titles.set(chat.threadId, title).set(chatId, title);
    }
    return titles;
  }, [projection]);
  const name = (id: string) => names.get(id) ?? "a deleted chat";
  return (
    <div className="bset-list">
      <Switch
        label="Watch my chats"
        hint="Reports here when one finishes, fails or needs you"
        className="bset-switch"
        checked={watch?.on ?? false}
        onChange={(on) => void run({ type: "buddies.watch.set", on })}
      />
      {(watch?.muted ?? []).map((chatId) => (
        <div key={chatId} className="bset-row">
          <span className="bset-chat">Not watching {name(chatId)}</span>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => void run({ type: "buddies.watch.mute", threadId: chatId, muted: false })}
          >
            Unmute
          </Button>
        </div>
      ))}
      {follows.map((follow) => (
        <div key={follow.followId} className="bset-row">
          <span className="bset-chat">
            When {name(follow.watch)} is done, tell {follow.to ? name(follow.to) : "you"}
          </span>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => void run({ type: "buddies.follow.remove", followId: follow.followId })}
          >
            Remove
          </Button>
        </div>
      ))}
    </div>
  );
}
