# Smart compact

Approved in chat on 2026-12-29.

**Why.** Long chats cost tokens on every message. Compacting should happen when it saves the most, work for
every agent, and need no tuning.

## What it does

- **Meter for every agent.** Once a chat has started, the context ring always shows. An agent that has not
  reported its context gets an empty ring that says so. A reported context of 0 is never real (Claude's own
  notices carry zero counts), so it is dropped when it arrives and skipped in chats already saved.
- **Droid.** After each turn ZLI asks `droid.get_context_stats`, and `/compact` runs `droid.compact_session`.
  Checked live on the installed CLI: the session id stays the same and the session remembers what it was told.
- **While you are away.** A chat of 200k tokens or more compacts about 3 minutes before its prompt cache expires,
  so the compaction reads it at the cache's price. The runtime does the waiting (`IdleCompactor`), so the chat need
  not be open. It leaves out chats marked Done, sub-agents, buddies and side chats, chats with work or a question
  open, and pauses under 15 minutes. It compacts once per break. Only Claude reports when its cache expires.
- **Quiet.** A compaction does not mark a chat unread, send a Finished notification, or move the chat up the list.
- **When you return.** The backup, for example after ZLI was closed. A chat of 200k tokens or more whose prompt cache has expired compacts before the next
  message goes. Claude reports the expiry; other agents count as expired 70 minutes after their last turn.
  A chip beside Send, "Compact 240k", turns this off for that message. Only agents that compact their own
  session do this.
- **Nearly full.** Unchanged: at 85%, once a turn ends.
- **Divider.** "Compacted 240k → 18k tokens".
- **Settings.** One Smart compact switch. The percentage and Claude's separate limit are gone, and a saved
  Claude limit no longer applies.

## Approaches

- **Before the cache expires, with the return chip as backup (picked).** In the saved history of one heavy user, 14%
  of Claude chats reread nearly everything after 20 to 55 minutes, and 89% did after 75. They came back to 49 of 81
  long chats, for a median of about 4 more turns, so the abandoned ones cost less than the returns save.
- **Only when you return.** T3 Code's default. Spends nothing on abandoned chats, but compacts at full price while
  the person waits.
- **In the background on a copy.** T3 Code's beta. Reads Claude's undocumented session files, so an update can
  break it.
- **Only offer it.** Safest, but saves nothing unless clicked.

## Not included

- Gemini and Cursor have no compact command. They keep the summary way and do not compact on return.
- Compacting at 85% and on return run from the open chat.
- Chats on another machine are not compacted while away; its runtime is not told the plan.

## Plan

1. Shared and Claude: drop zero contexts. Droid: context stats and native compacting. Tests in each package.
2. Web logic: `latestContext` skips zeros and anything from before a compaction; `returnCompactAt`.
3. Web UI: meter without data, chip beside Send, divider text.
4. Settings: one switch; remove `claudeAutoCompactTokens` through to the CLI argument.
5. Run every check, then look at it in the app.
