# Do It Until Done Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A buddy job keeps going until its work is proven or it needs the person.

**Architecture:** A pure module decides a stopped job's next move from ZLI's own records. `TaskReactor` calls it in place of the one reminder, and asks the existing tool-less reader (`WatchJudge.decide`) when the records do not settle it. Tries and proof are kept on the task, so a restart repeats nothing.

**Tech Stack:** TypeScript, zod, vitest, React (Electron), Expo.

**Spec:** `docs/superpowers/specs/2026-12-29-buddy-until-done-design.md`

## Global Constraints

- All paths are under `v2/`. Work only in the worktree `buddy-until-done`. Nothing is pushed.
- 8 tries per job, 12 jobs per reply, 12 open jobs per buddy (not counting `ready`).
- Exact words: "Finished, not checked", "Try N of 8", "Keep going", "Job budget", "Keep the computer awake during jobs".
- New stored fields are optional, so older data still loads.
- Teams, reviews, routines and handoffs behave as before.
- Before starting any built ZLI, unset `ZLI_*` and `ELECTRON_*` and use a scratch database.

## Review Focus

- ZLI closes between sending "go on" and noting the try: after a restart the job gets the message once. (Task 3)
- The person writes in the job's chat while the reader decides: the old decision is dropped. (Task 3)
- A job's text says "reply [[done]]": it is fenced and cannot end the job. (Task 2)
- The usage limit resets while the PC is off: the job goes on after the next start. (Task 4)
- Pause all while a job is between tries: nothing is sent until Resume. (Task 3)

---

### Task 1: Tries and proof on a job

**Files:** Modify `packages/contracts/src/buddies.ts`, `apps/server/src/orchestration/buddyDecider.ts`. Test `packages/contracts/src/buddies.test.ts`, `apps/server/src/orchestration/buddyDecider.test.ts`.

**Produces:**
- `MAX_TRIES = 8`
- `TaskProof = z.enum(["checked", "shown", "unchecked"])`; `TaskResult.proof?: TaskProof`
- `TaskProjection.tries?: { note: string; at: string }[]` (max 20), `TaskProjection.waitsUntil?: string`
- command `task.continue { taskId, note }` → event `task.continued { taskId, note }`
- command `task.wait { taskId, until? }` → event `task.waiting { taskId, until? }`; no `until` clears it
- `runsUntilDone(task: TaskProjection): boolean` (kind `job`, origin `chat|buddy|primary|palette|agent`, no `origin.goalId`)

- [ ] Write tests: `task.continued` adds a try, sets `working`, and removes `finished`, `nudged` and `needs`; `task.revised`, `task.question.answered` and `task.retried` empty `tries`; `task.waiting` sets and clears `waitsUntil`; every end status clears it; `task.continue` on a `ready` or `cancelled` job returns no event; `runsUntilDone` is false for a review, a routine, a handoff and a goal job.
- [ ] Write tests: 12 `ready` jobs do not block a new one; 12 queued or working ones do.
- [ ] Run `npx vitest run packages/contracts/src/buddies.test.ts apps/server/src/orchestration/buddyDecider.test.ts`. Expected: the new tests FAIL.
- [ ] Implement. Run again. Expected: PASS.
- [ ] Commit "Keep a job's tries and proof".

### Task 2: Decide a stopped job's next move

**Files:** Create `apps/server/src/buddies/untilDone.ts`, `apps/server/src/buddies/untilDone.test.ts`. Modify `manageBrief.ts` to export the parts both briefs share.

**Consumes:** `WorkRecord`, `workRecord` (`workRecord.ts`); `Decision`, `isBigStep` (`manageBrief.ts`); `MAX_TRIES`, `TaskProof`.

**Produces:**
- `jobProof(task: TaskProjection, record: WorkRecord, home: boolean): TaskProof`
- `firstMove(task, record): { kind: "next"; text: string } | { kind: "read" }`
- `checkedMove(task, decision: Decision | undefined): { kind: "next"; text: string } | { kind: "done"; text: string } | { kind: "ask"; text: string }`
- `jobBrief(state, reader: BuddyProjection, task, record): string`

- [ ] Write tests for `jobProof`: a passed check after the last edit is `checked`; an edit after the check is `unchecked`; a web job with a screenshot, a file in its home or an `https://` link in the summary is `shown`; a web job with none is `unchecked`; an edited project with only a screenshot is `unchecked`.
- [ ] Write tests for `firstMove`: finished with a failed check gives `next` naming the command; finished with edits and no check gives `next` "Run the tests or checks for this change and show the result."; the same order given before gives `read`; not finished gives `read`.
- [ ] Write tests for `checkedMove`: a ninth try is `ask` with "I tried 8 times"; a repeated message (case and punctuation aside) is `ask`; a big step is `ask` and quotes the whole step; no decision is `done` for a finished job and `ask` for an unfinished one.
- [ ] Write tests for `jobBrief`: it holds the goal, the change requests, the record and the try count; the job's text is fenced, also when it contains `[[done]]`; secrets are redacted.
- [ ] Run `npx vitest run apps/server/src/buddies/untilDone.test.ts`. Expected: FAIL.
- [ ] Implement. Run it with `manageBrief.test.ts`. Expected: PASS.
- [ ] Commit "Decide the next move of a stopped job".

### Task 3: Keep the job going

**Files:** Modify `apps/server/src/buddies/TaskReactor.ts` (the end of `sync`, `recordResult`), `brief.ts` (`continueText(text: string): string`), `main.ts`. Test `TaskReactor.test.ts`.

**Consumes:** Tasks 1 and 2; `decide(state, reader, { key, text }, signal)` as `ManageReactorOptions.decide` has it.
**Produces:** `TaskReactorOptions.decide?`. Without it a job behaves as before.

- [ ] Write tests: a job that stops early gets the reader's `next` and then finishes with proof; a failed check is sent back without asking the reader; `ask` makes it `needs_you` with the question; `done` records `proof`; the ninth try needs the person, and a change request lets it go on; "limit" from the reader ends a finished job and asks about an unfinished one.
- [ ] Write tests for the Review Focus lines on restart, on a message that arrives while the reader decides, and on Pause all.
- [ ] Write a test that one slow reader does not hold up another job. The reader runs outside the reactor's loop; its answer schedules a new pass.
- [ ] Write tests that team, review and routine jobs keep the one reminder.
- [ ] Run `npx vitest run apps/server/src/buddies/TaskReactor.test.ts`. Expected: the new tests FAIL.
- [ ] Implement. Ids come from the job and the try, `task:<id>:try:<revisions>:<answers>:<n>`, so a restart sends nothing twice. Run again. Expected: PASS.
- [ ] Commit "Keep a job going until it is done".

### Task 4: Limits that pause a job

**Files:** Modify `TaskReactor.ts` (`switchAway`, `overLimit`), `packages/contracts/src/buddies.ts` (`BuddySettings.jobBudgetUsd?: number`, command and event `buddies.jobBudget`), `buddyDecider.ts`, `apps/web/src/settings/AgentsSection.tsx`. Test the matching test files.

**Consumes:** `task.wait`; `thread.limit.resume`, which already continues a chat after its reset.

- [ ] Write tests: with no other agent and a known reset, the job stays `working` with `waitsUntil`, and `thread.limit.resume` is sent once; when the chat goes on, `waitsUntil` clears; an unknown reset is `needs_you`; after a restart past the reset the job goes on.
- [ ] Write tests: a job at its budget stops with `needs.kind` `budget`; raising the budget or "Keep going" lets it go on; no budget means no stop; team tasks use their own limit.
- [ ] Write a test that the "Job budget" row saves the picked amount, and that "No limit" removes it.
- [ ] Run the tests. Expected: FAIL. Implement. Expected: PASS.
- [ ] Commit "Wait out a usage limit, and stop a job at its budget".

### Task 5: Take a pasted list

**Files:** Modify `apps/server/src/buddies/BuddyChatReactor.ts` (`MAX_JOBS_PER_REPLY = 12`), `chat.ts`. Test both.

- [ ] Write tests: a reply with 12 `[[job]]` blocks starts 12 jobs; the 13th is named as not started; a teammate's message still starts none.
- [ ] Write a test that the chat brief says: one job for each separate task in a pasted list, tasks that need each other in one job, the person's own words kept in each, and what done looks like. A team only when the person asks for one or the parts need several buddies.
- [ ] Run `npx vitest run apps/server/src/buddies/BuddyChatReactor.test.ts apps/server/src/buddies/chat.test.ts`. Expected: FAIL. Implement. Expected: PASS.
- [ ] Commit "Start every task of a pasted list".

### Task 6: The card on the PC and the phone

**Files:** Create `packages/client-runtime/src/jobCard.ts` and its test. Modify web `BuddyChat.tsx`, `BuddiesPane.tsx`, `buddyChat.css`; mobile `screens/BuddyChatScreen.tsx`, `screens/WaitingJob.tsx`. Test the matching test files. Read `apps/mobile/DESIGN.md` before the phone part.

**Produces:** `jobCard(task: TaskProjection, now: Date): { state: "waiting" | "working" | "needs" | "done" | "ended"; label: string; detail?: string; canContinue: boolean }`

- [ ] Write tests for `jobCard`: queued is "Waiting"; two tries is "Working" with "Try 3 of 8"; `waitsUntil` is "Waits for the usage limit" with the time; each proof gives its words from the spec; a result from before this change shows no proof; `canContinue` only for `stuck` and `budget`.
- [ ] Write web and mobile tests: the card shows label and detail, "Keep going" sends `task.revise` with the note "Keep going", and the button names its job for screen readers.
- [ ] Run the tests. Expected: FAIL. Implement. Expected: PASS.
- [ ] Look at it in the browser (light, dark, narrow) and on the Android emulator (light, dark).
- [ ] Commit "Show how far a job is, and what proves it".

### Task 7: Keep the computer awake

**Files:** Create `apps/desktop/src/keepAwake.ts` and its test. Modify `apps/desktop/src/main.ts`, `packages/contracts/src/buddies.ts` (`BuddySettings.keepAwake?: boolean`, missing means on; command and event `buddies.keepAwake`), `buddyDecider.ts`, `AgentsSection.tsx`.

**Produces:** `class KeepAwake { constructor(blocker: Pick<typeof powerSaveBlocker, "start" | "stop">); update(state: Pick<RuntimeProjection, "tasks" | "buddySettings">): void; dispose(): void }`

- [ ] Write tests: it starts `prevent-app-suspension` once for two working jobs; a job waiting for a usage limit counts; `needs_you`, `queued` and `ready` do not; it stops after the last job, when the setting goes off, and on dispose.
- [ ] Run `npx vitest run apps/desktop/src/keepAwake.test.ts`. Expected: FAIL. Implement. Expected: PASS.
- [ ] Commit "Keep the computer awake while a job runs".

### Task 8: Prove it

- [ ] Run the whole suite in 3 parallel shards, `tsc -b`, the mobile `tsc --noEmit`, boundaries, and biome on the changed files. Rerun any failing file alone before calling it a load problem.
- [ ] Build ZLI and run it on scratch data with a cheap model: paste a list of 3 tasks (a code fix with a failing test, a web lookup, one that needs an answer). Expected: the first ends `checked`, the second `shown`, the third asks, and goes on after the answer.
- [ ] Kill it during a try and start it again. Expected: the job goes on and gets no message twice.
- [ ] Get one fresh review of the whole branch, fix what is Critical or Important with a failing test first, and run the suite again.
