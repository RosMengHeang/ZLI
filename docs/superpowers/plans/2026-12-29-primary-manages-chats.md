# Primary Manages Chats Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show every chat on a board in Primary, let the person answer any of them there, and let Primary run handed-over chats to a proven end.

**Architecture:** Hand-overs are a new `managed` list in the event-sourced projection. A new `ManageReactor` judges a managed chat each time its turn ends, through the tool-less reader that `WatchJudge` already starts, and code checks each verdict before acting. The board is a pure function over the projection in `client-runtime`, drawn by the PC and the phone.

**Tech Stack:** TypeScript, zod, vitest, React (Electron), React Native (Expo), biome.

**Spec:** `docs/superpowers/specs/2026-12-29-primary-manages-chats-design.md`

## Global Constraints

- All paths are under `v2/`. Work only in this worktree. Never push, open a PR or merge.
- New fields and lists are optional. `ReportKind` gets no new value.
- At most 10 managed chats, 8 messages without the person, 60 managed readings a day, 30 watch readings a day.
- Primary never answers approvals or secrets. A big `next` is never sent without a click.
- Text sent to a chat starts with `From <Primary's name>, not from the person:`.
- Copy: "Give to Primary", "Take back", "With Primary", "Stop all", "Send it", "Don't send"; group names "Needs you", "Failed", "Working", "Quiet", "Done". Use the Primary's own name where one is known.
- UI follows the antislop skills and existing row, button and card styles.
- Never open a ZLI on the real `runtime.sqlite`; strip `ZLI_*` and `ELECTRON_*` first.

## Review Focus

1. The person writes in a chat while Primary is deciding: the decision is dropped. (Task 5)
2. ZLI closes between sending and noting: the message is not sent twice. (Task 5)
3. A chat moves to another model or is deleted while managed: it stays managed, or is let go. (Task 1, Task 5)
4. Watching is off, but a chat is managed: it is still looked after, and other chats are not. (Task 2)
5. A piped or background check that "passed" while tests failed: the output reaches the reader, and background runs do not count as proof. (Task 4)

---

### Task 1: The hand-over in the data

**Files:** Modify `packages/contracts/src/{watch,buddies,projections}.ts`, `packages/remote-protocol/src/{policy,peerPolicy}.ts`, `apps/server/src/orchestration/{buddyDecider,decider}.ts`. Test: `packages/contracts/src/watch.test.ts`, `buddyDecider.test.ts`, `decider.test.ts`, `policy.test.ts`, `peerPolicy.test.ts`, `earlierVersions.test.ts`.

**Produces:**
```ts
MANAGE = { chats: 10, messages: 8, readsPerDay: 60 }
Managed = { chat: string; goal?: string; at: string; step?: string; waiting?: string }
// chat is mutedAs(thread); step is the last step seen to; waiting is the line the person must answer
managedOf(state, thread): Managed | undefined
watchedSince(state, thread): number | undefined   // earliest of watch.since (on, not muted) and managed.at
watches(state, thread): boolean                    // now also true for a managed chat
ReportItem.advice?: string; ReportItem.given?: true
commands: buddies.manage.set {threadId, goal?}, buddies.manage.remove {threadId}, buddies.manage.stop {},
          buddies.manage.step {chat, step, waiting?}
events:   buddies.manage.added {managed: {chat, goal?}}, buddies.manage.removed {chat}, buddies.manage.stepped {chat, step, waiting?}
```

- [ ] Write failing tests: set keeps chat by session, unmutes it, and a second set changes only the goal; an 11th chat is refused with "Primary has 10 chats already. Take one back first."; a buddy's, side or helper chat is refused; muting removes the hand-over; `manage.stop` removes all and stops only the working ones; a chat on a new model is still managed; phones may send set, remove and stop, not step; people a project is shared with may send none and see `managed: []`.
- [ ] Run them, expect failures for unknown commands. Implement. Run, expect pass. Commit "Add the data for giving chats to Primary".

### Task 2: Watch managed chats, also with watching off

**Files:** Modify `apps/server/src/buddies/{watchEvents,WatchReactor}.ts`. Test: their tests.

**Consumes:** `watchedSince`, `managedOf`. **Produces:** `ReportItem.advice` set whenever the judge advises on a question.

- [ ] Write failing tests: watching off and one managed chat → only that chat's failure is reported and restarted; a managed chat's plain finished turn is not reported by the watch, but a follow-up on it still runs; a managed chat's question goes to the judge without the 2 minute wait; an unmanaged one still waits; advice is in `item.advice`.
- [ ] Run, expect fail. Implement: replace `since` in `findCases` with `watchedSince` per chat. Run, expect pass. Commit "Look after chats given to Primary, also with watching off".

### Task 3: The board

**Files:** Create `packages/client-runtime/src/chatBoard.ts` and its test; export from the index.

**Produces:**
```ts
type BoardGroup = "needs" | "failed" | "working" | "quiet" | "done"
type BoardRow = { threadId; chatId; title; project?; provider; group: BoardGroup; line: string; since?: string; managed: boolean; looked: boolean; requestId? }
chatBoard(state, now: number): BoardRow[]        // in group order, newest first inside one
boardLine(rows): string | undefined              // "2 need you, 1 working"
chatRequests(state): ThreadRequestProjection[]   // open requests of watched chats
hiddenInReport(item, open: ReadonlySet<string>): boolean
```

- [ ] Write failing tests, one per rule: open request or `waiting` on the current step → needs; failed → failed; working, or managed and between steps → working; no news for 20 minutes or a usage limit → quiet; ended within 24 hours → done, a stopped one says "Stopped"; older idle chats are left out unless managed; muted chats show with `looked: false`; watching off still lists all; secrets in titles and lines are hidden; `chatRequests` leaves out unwatched chats and buddies' own.
- [ ] Run, expect fail. Implement. Run, expect pass. Commit "Work out where every chat stands".

### Task 4: The record and the verdict

**Files:** Create `apps/server/src/buddies/{manageBrief,workRecord}.ts` with tests; modify `WatchJudge.ts` and test, `contracts/{provider,rpc}.ts` (`judging: true | "manage"`).

**Produces:**
```ts
workRecord(steps, checkpoints): { files: string[]; added: number; removed: number; checks: (CheckRun & { output?: string })[]; proof: "none-needed" | "missing" | "failed" | "passed" }
manageBrief(state, primary, { thread, title, goal, record }): string
type Decision = { kind: "next" | "done" | "ask"; text: string }
parseDecision(raw): Decision | undefined         // exactly one marker, else undefined
isBigStep(text): boolean
WatchJudge.decide(state, primary, ask: { key; text }, signal): Promise<string | "limit" | undefined>
```
`checks` holds check commands finished after the last edit; background ones are left out; output is the last 600 characters. Changed files with no check → missing; any last run failed → failed.

- [ ] Write failing tests: each `proof` value; an edit after the check makes it missing; a background check does not count; two markers in a reply give no decision; markers from the chat stay inside the fence; big steps held: push, merge, open a PR, deploy, publish, release, buy, delete the database, `rm -rf`, credentials, production; ordinary ones pass: "add a test for expired tokens", "remove the unused import", "fix the password reset test"; the two daily limits are counted apart.
- [ ] Run, expect fail. Implement. Run, expect pass. Commit "Let Primary decide the next step of a chat".

### Task 5: The loop

**Files:** Create `apps/server/src/buddies/ManageReactor.ts` and test; wire in `main.ts`.

**Consumes:** Tasks 1, 2, 4. **Produces:** `new ManageReactor(engine, { decide, steps, now?, tickMs?, onError? })`, `stop()`, `tick()`, `waitForIdle()`.

A step key is `turn:<last turn id>`, or `given:<at>` for a chat with no turn since the hand-over. A chat is due when idle, failed or stopped at hand-over, with nothing queued, no open request, no live helper, and a key other than `managed.step`. A message's queue id is `manage:<hash of chat and step>`; the count and the repeat check read those ids after the person's last message.

- [ ] Write failing tests: hand-over posts one line with `given`; idle chat is judged at once, working one after its turn; `next` is sent signed, once, also after a restart before `step` was noted; `done` with proof passed reports "done. <text> `pnpm test` passed, 2 files changed." and lets go; `done` with missing proof sends the check request once, then waits as "finished, not checked"; `done` with failed proof is never reported as done; big `next` becomes an item with `pass` to the same chat; 8 messages or a repeat → asks; the person writing, taking back, muting or pausing during a decision drops it; no decision → waits with "I couldn't decide what is next."; the limit says so once; a deleted chat is let go; a sign-in error asks the person.
- [ ] Run, expect fail. Implement. Run, expect pass. Commit "Let Primary run a chat to its end".

### Task 6: Giving a chat by asking

**Files:** Modify `apps/server/src/buddies/{chat,BuddyChatReactor}.ts` and tests.

Markers: `[[manage chat="<name or id>"]]<goal>[[/manage]]`, `[[release chat="<name or id>"]][[/release]]`. Primary only. Its list of chats says "with you" and the goal.

- [ ] Write failing tests: both markers act and leave the reply text; an unclear name asks which; another buddy says who to ask; in a group nothing happens; placeholders do nothing.
- [ ] Run, expect fail. Implement. Run, expect pass. Commit "Let people give Primary a chat by asking".

### Task 7: The PC

**Files:** Create `apps/web/src/buddies/{ChatBoard,ChatRequests}.tsx`, `chatBoard.css`, tests. Modify `BuddiesPane.tsx` (Chats tab, first, Primary only), `BuddyChat.tsx` (requests above the message box, hidden report lines), `ReportCard.tsx` (Take back), `BuddyList.tsx` and `SidebarBuddies.tsx` (status line, count), `HandChatDialog.tsx`, `chat/RequestCard.tsx` (optional `chat: { title, onOpen }`, `advice`), `sidebar/Sidebar.tsx` (menu, "With Primary"), `shell/AppShell.tsx`.

- [ ] Load antislop and antislop-ui. Write failing tests: rows under their groups; Done folded after 5; a row opens its chat; Give, Take back and Stop all send their commands; the card shows the chat's name, pages, answers the right chat and shows advice; a report line with a live card is hidden and returns settled; dialog with Primary picked sends `buddies.manage.set`; sidebar menu and note; other buddies have no Chats tab.
- [ ] Run, expect fail. Implement. Run, expect pass. Look at it in the browser pane, light, dark and narrow. Commit "Show the chat board and requests in Primary".

### Task 8: The phone

**Files:** Create `apps/mobile/src/screens/ChatBoardScreen.tsx`, `apps/mobile/src/lib/board.ts` and test. Modify `navigation.ts`, `Navigator.tsx`, `BuddyChatScreen.tsx`, `ReportCard.tsx`, `lib/reports.ts`, `lib/buddies.ts`, `AgentScreen.tsx`, `HandChatSheet.tsx`, `demoDesktop.ts`.

- [ ] Write failing tests for `lib/`: board sections, status line, hidden report lines, give and take back commands. Implement. Run, expect pass. Commit "Show the chat board on the phone".

### Task 9: Whole suite, real run, review

- [ ] Run in parallel: full vitest in shards, `tsc -b`, biome, boundaries. Expect clean.
- [ ] Real run on scratch data, PC and Android emulator: hand a chat over to a real end; answer one question from Primary; have one big step held, then sent; take one back; Stop all.
- [ ] One fresh reviewer on the whole range; fix Critical and Important findings test-first; rerun the suite.
