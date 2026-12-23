# Mid-chat switching implementation plan

**Goal:** Change agent, reasoning and permission during a reply on desktop and phone, and hand the next agent a work record.

**Architecture:** `v2/packages/client-runtime` holds the handoff text, the saved waiting switches and the runner. The desktop window keeps and runs them; phones ask it through the gateway. Nothing in `v2/apps/server` changes.

**Spec:** `docs/superpowers/specs/2026-12-23-mid-chat-switching-design.md`

## Constraints

- Work record up to 12,000 characters; chat text up to 40,000; last 15 commands; output for the latest 3 failures only.
- A permission mode never becomes looser on its own.
- Interface text follows antislop and `DESIGN.md`: no em dashes, plain words, visible focus, 44px touch targets on the phone.

## Tasks

- [x] **1. Handoff text.** Move `handoffTranscript`, `takeoverContext`, `movedText` and `conversationThreads` to client-runtime; the web files re-export them. Add `workRecord({ activities, review })`. Tests: plan, files, commands, failures, cut-off step, budget, nothing to report.
- [x] **2. Switch store and runner.** `ChatSwitches` (saved switches, held text, failures) and `ChatSwitchRunner` (wait, stop, start, queue). Tests: waits for reply and queue, switch now, queued messages move in order, files block, failed start, start refused, reload after start, another device switched first, idle flicker between queued messages.
- [x] **3. Desktop.** Runner above the chats, waiting line in the tray, picker open during a reply, held text, settings line with Switch now, record in every handoff. Component tests.
- [x] **4. Phone.** Runner in the link provider, agent list in the Model sheet, waiting line, one conversation per chat, resume after a failed switch. Policy test for every command the runner sends.
- [x] **5. One owner.** The desktop keeps the phones' switches too (`SwitchRelay`, `gateway.switch`), holds and moves files, and keeps a failed switch with Try again. Tests: phone gone while a switch waits, older desktop, older phone, files of queued messages, late cancel, failed handover.
- [x] **6. Verify.** `pnpm run verify`, then the desktop app, then the phone app where an emulator is available.

## Review focus

- The chat is idle for an instant between two queued messages: do not switch there.
- The app reloads after the new agent started: finish, do not start a second one.
- The new agent fails to start: held text is not lost.
- An agent that takes messages mid-reply: a reasoning change must start a new turn.
- A summary compaction is due on the same reply: the switch goes first.
