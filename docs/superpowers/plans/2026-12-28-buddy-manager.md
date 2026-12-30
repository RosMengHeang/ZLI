# Primary as manager: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Keep buddy chats out of Chats, keep Primary answering when an agent's sign-in fails, and let Primary watch, report on and look after the person's chats.

**Architecture:** A new `WatchReactor` in the server turns engine events into reports in Primary's chat. Reports need no model. When judgment is needed, a one-off read-only chat without tools returns markers, which the server checks before acting. PC and phone draw the same report data.

**Tech Stack:** TypeScript, zod contracts, event-sourced `Engine`, React (web), React Native (phone), vitest, biome.

**Spec:** `docs/superpowers/specs/2026-12-28-buddy-manager-design.md`

All paths below are under `v2/`. Run commands from `v2/`.

## Global Constraints

- Every contract addition is optional; existing data loads unchanged.
- Turn length to report: 2 minutes. Wait before reporting a question or approval: 2 minutes. Quiet: 20 minutes. Grouping: 60 seconds. Judgment wake-ups: 30 per local day. Follow-ups kept: 20. Restarts: 1 per failure. Left-out agent retried after: 30 minutes.
- Primary never answers an approval, merges, opens a PR, or passes text to another project by itself.
- Watching is off until the person accepts the offer. "Pause all" pauses it.
- Every command a reactor sends has a stable id (`stableId`), so a restart never repeats it.
- The word in the UI is "buddy". No new visual style. Load `.codex/skills/antislop` and `antislop-ui` before Tasks 5 and 6.
- Before each commit: the task's tests, `npm run typecheck`, `npx biome check <changed files>`.

## Review Focus

1. The person answers a question while Primary is judging it: Primary's answer is dropped, and the item reads "You answered". (Task 7)
2. A failed chat has no agent session to resume: no restart is tried, and the report says to open it. (Task 7)
3. A burst of 50 chats finishing at once: one report with 12 items and "and 38 more". (Task 4)
4. Primary is replaced by another buddy: watching follows the new Primary. (Task 4)
5. A question asks for a secret: Primary never answers it or quotes it. (Task 7)

---

### Task 1: One rule for a buddy's own chat

**Files:**
- Modify: `packages/contracts/src/buddies.ts:61-82`, `packages/contracts/src/provider.ts` (ThreadProjection), `packages/contracts/src/rpc.ts` (thread.start)
- Modify: `apps/server/src/orchestration/decider.ts` (thread.start), `apps/server/src/buddies/BuddyChatReactor.ts:540`
- Modify callers: `apps/web/src/shell/AppShell.tsx:541,600`, `apps/web/src/sidebar/Sidebar.tsx:372`, `apps/mobile/src/lib/views.ts:146,174`, `apps/desktop/src/agents/AgentControlActions.ts:262`
- Test: `packages/contracts/src/buddies.test.ts:250`, `apps/web/src/sidebar/Sidebar.test.tsx:1325`, `apps/mobile/src/lib/views.test.ts`, `apps/server/src/buddies/BuddyChatReactor.test.ts`, `apps/desktop/src/agents/AgentControlActions.test.ts`

**Interfaces produced:**
- `ThreadProjection.buddyChat?: string` (buddy id), same field on the `thread.start` command
- `type ChatOwners = Pick<RuntimeProjection, "buddies" | "tasks"> | undefined`
- `buddyChatRule(state: ChatOwners): (thread) => boolean` and `buddyWorkRule(state: ChatOwners)`; the thread pick gains `worktreeId` and `buddyChat`

The web removes the homes project from its projection (`runtimeStore.ts:177`), so the rule finds a home through `buddy.home.worktreeId`, never through the project.

- [ ] **Step 1: Failing contract test**

```ts
it("knows a buddy's earlier chats without their name", () => {
  const isBuddyChat = buddyChatRule({
    buddies: [{ buddyId: "b1", name: "Primary", chatThreadId: "now", home: { worktreeId: "home", path: "C:/h" } }],
    tasks: [{ taskId: "t1", buddyId: "b1", threadId: "web-job" }],
  } as never);
  const thread = (threadId: string, extra: object = {}) => ({ threadId, worktreeId: "home", unattended: true, ...extra }) as never;
  expect(isBuddyChat(thread("now"))).toBe(true);
  expect(isBuddyChat(thread("unnamed"))).toBe(true);
  expect(isBuddyChat(thread("marked", { worktreeId: "gone", buddyChat: "b1" }))).toBe(true);
  expect(isBuddyChat(thread("web-job"))).toBe(false);
  expect(isBuddyChat(thread("mine", { worktreeId: "w1", unattended: undefined, sessionId: "s" }))).toBe(false);
});
```

- [ ] **Step 2:** `npx vitest run packages/contracts/src/buddies.test.ts` → the new test fails.
- [ ] **Step 3: Implement.** True when any holds: `buddyChat` is set; the id is a buddy's `chatThreadId`; it is unattended, in a buddy's home worktree and no task's `threadId`; or the old name rule (kept only for chats from before homes). Move existing tests and every caller to the new argument. `BuddyChatReactor.open` passes `buddyChat: buddy.buddyId`.
- [ ] **Step 4: Failing reactor test** "opens three chats in a row and none is listed": fail the chat with `thread.status` `failed` twice, send again, and expect every thread in the projection to satisfy `buddyChatRule(state)`. Add to `AgentControlActions.test.ts`: `list_agents` leaves out a thread with `buddyChat`, except the caller's own entry.
- [ ] **Step 5:** Make `AppShell` and `list_agents` use the rule. Run the five test files → pass.
- [ ] **Step 6: Commit** `Keep every buddy's own chat out of the Chats list`

### Task 2: Primary switches agent when one cannot sign in

**Files:**
- Create: `apps/server/src/buddies/leftOut.ts`, `leftOut.test.ts`
- Modify: `apps/server/src/buddies/autopick.ts:88-110`, `BuddyChatReactor.ts:373-390,508-545`, `chat.ts` (`send_to_agent`)
- Test: `autopick.test.ts`, `BuddyChatReactor.test.ts`

**Interfaces:**
- Consumes: the sign-in patterns in `apps/server/src/accounts/runProblems.ts`; export a predicate from there if none fits
- Produces: `class LeftOut { add(provider: string, why: string, at: number): void; clear(provider: string): void; has(provider: string, now: number): boolean }`, 30 minutes per entry

- [ ] **Step 1: Failing tests**
  - `autopick`: with engine `{ mode: "prefer", provider: "vibe" }`, `candidatesFor` returns Vibe and Claude Code, and `pickEngine` picks Vibe. With Vibe excluded it picks Claude Code. `locked` returns only its own provider.
  - Reactor, two providers: the first chat fails with "Failed to authenticate: OAuth session expired and could not be refreshed". Expect the second thread's provider to be the other one, and the delivered answer to start with `Claude Code needs a new sign-in, so I'm using Vibe.`
  - Reactor, `locked`: no second provider is tried; the reply names the agent and says to sign in.
  - `LeftOut`: true at 29 minutes, false at 31, false after `clear`.
- [ ] **Step 2:** Run both files → fail.
- [ ] **Step 3: Implement.** `candidatesFor` narrows only for `locked`; `scoreCandidates` puts a preferred provider first whatever its score. A sign-in failure adds the provider to `LeftOut` at once instead of using up `MAX_STARTS`; any other start failure adds it after two tries. Clear a provider when `providers.fresh()` shows its login went from signed out to signed in.
- [ ] **Step 4:** In `chat.ts`, replace `send_to_agent` with `message_agent`. Add a test that every tool the brief names exists in `apps/desktop/src/agent-tool/mcp.ts`, by reading that file's text.
- [ ] **Step 5:** Run → pass. **Commit** `Let a buddy switch agents when one needs a new sign-in`

**Tasks 1 and 2 can ship as their own pull request.**

### Task 3: Watch data and commands

**Files:**
- Create: `packages/contracts/src/watch.ts`, `watch.test.ts`
- Modify: `packages/contracts/src/buddies.ts` (BuddyMessage, BuddySettings, commands, events, projection), `index.ts`, `projections.ts`
- Modify: `apps/server/src/orchestration/buddyDecider.ts`, `packages/remote-protocol/src/peerPolicy.ts`
- Test: `buddyDecider.test.ts`, `earlierVersions.test.ts`, `peerPolicy.test.ts`

**Interfaces produced:**

```ts
type ReportKind = "finished" | "failed" | "question" | "approval" | "quiet" | "limit" | "follow";
type ReportItem = {
  itemId: string; threadId: string; kind: ReportKind; text: string;
  requestId?: string; choices?: string[]; settled?: string;
};
type Watch = { on: boolean; since?: string; muted: string[]; offered?: true };
type Follow = { followId: string; watch: string; then: "tell-me" | "tell-chat"; to?: string; note: string; at: string };
const WATCH = { minTurnMs: 120_000, askMs: 120_000, quietMs: 1_200_000, groupMs: 60_000, wakesPerDay: 30, follows: 20, items: 12 };
function reportText(items: readonly ReportItem[], chatName: (threadId: string) => string): string; // plain text for older phones
function watches(state: RuntimeProjection, thread: ThreadProjection): boolean;
```

Commands, with past-tense events: `buddies.watch.set {on}`, `buddies.watch.offered`, `buddies.watch.mute {threadId, muted}`, `buddies.follow.set {follow}`, `buddies.follow.remove {followId}`, `buddy.report.post {buddyId, messageId, text, items}`, `buddy.report.settle {messageId, itemId, settled}`. `BuddyMessage` gains `report?: { items: ReportItem[] }`, `BuddySettings` gains `watch?`, `RuntimeProjection` gains `follows?`.

- [ ] **Step 1: Failing tests**
  - Turning on sets `since`; turning off and on again renews it.
  - A 21st follow is rejected with "You have 20 follow-ups already. Remove one first."
  - `follow.set` with `tell-chat` needs `to`, and both chats must exist.
  - Settling an item twice keeps the first text. Deleting a chat removes its mute and its follows.
  - `watches` is false for each of: a buddy's chat, an unattended chat, `joins`, `forkOf`, `startedBy`, `forBuddy`, `move`, muted, watching off.
  - A peer sending any of these commands is refused, and `follows` is stripped from a peer's projection.
  - 0.1.24 still opens a database holding every new event.
- [ ] **Step 2:** Run → fail. **Step 3:** Implement. **Step 4:** Run → pass.
- [ ] **Step 5: Commit** `Add the data for Primary to watch chats`

### Task 4: WatchReactor and plain reports

**Files:**
- Create: `apps/server/src/buddies/WatchReactor.ts`, `watchEvents.ts`, and a test for each
- Modify: `apps/server/src/main.ts` (beside `routineReactor`, and its `stop`)

**Interfaces:**
- Consumes: Task 3
- Produces: `class WatchReactor { constructor(engine: Engine, options: { now?: () => Date; tickMs?: number; judge?: Judge; onError?: (error: unknown) => void }); stop(): void; waitForIdle(): Promise<void> }`
- Produces: `type Judge = (cases: readonly WatchCase[]) => Promise<void>`, `type WatchCase = { key: string; kind: ReportKind; threadId: string; turnId?: string; requestId?: string; follow?: Follow }`
- `watchEvents.ts`: `findCases(state: RuntimeProjection, seen: ReadonlySet<string>, now: number): WatchCase[]`, pure

A case's key is `watch:<threadId>:<kind>:<turnId | requestId | updatedAt>`, and its item id is `stableId(key)`. What was already reported is read back from the stored reports, so nothing extra is saved.

- [ ] **Step 1: Failing `findCases` tests**, one per row of the spec's event table, plus: a 119-second turn gives nothing and a 120-second one gives `finished`; `stopRequested` gives nothing; a usage limit with `autoResume` gives one `limit` case; events before `since` give nothing.
- [ ] **Step 2: Failing reactor tests with a fake clock**
  - Two chats finishing 30 seconds apart give one message with two items.
  - The person writes in the chat during the 60 seconds: no report.
  - 50 finish at once: 12 items, and the text ends with `and 38 more`.
  - Paused, or no Primary: no report. After Primary changes, the next report goes to the new one.
  - A new reactor over the same database repeats nothing, and reports a case found but not yet posted.
  - A question answered in its chat settles the item with `You answered`.
- [ ] **Step 3: Implement.** Line texts, with the chat's name in front: finished → first sentence of the last reply; failed → `failed: <error>`; approval → `waits for your approval`; quiet → `has shown nothing new for 20 minutes`; limit → `is at its usage limit and carries on by itself at <time>`. Clean replies with the existing `redactSecrets`.
- [ ] **Step 4:** Run → pass. **Step 5: Commit** `Report in Primary's chat what the person's chats did`

### Task 5: Reports on PC

**Files:**
- Create: `apps/web/src/buddies/ReportCard.tsx`, `ReportCard.test.tsx`, `WatchSettings.tsx`
- Modify: `apps/web/src/buddies/BuddyChat.tsx` (item kind `report`), `BuddyTabs.tsx` (`SettingsTab`, Primary only), `buddyChat.css`, `apps/web/src/sidebar/Sidebar.tsx` (chat menu)

**Interfaces produced:** `ReportCard({ message, projection, run, onOpenChat }: { message: BuddyMessage; projection: RuntimeProjection; run: Run; onOpenChat: (threadId: string) => void })`

- [ ] **Step 1: Failing tests**
  - A row shows the chat's name, its text and `Open`; the name and the button both open the chat.
  - A question shows its choices; clicking `Keep` sends `thread.user-input` with that answer. A settled item shows its text and no buttons.
  - An approval shows `Open` only, never Approve.
  - A chat deleted since shows its line without `Open`.
  - With Primary present and `watch.offered` unset, Primary's chat shows `Want me to keep an eye on your chats?` with `Yes, watch them` and `Not now`. Either one sends `buddies.watch.offered`; the first also sends `buddies.watch.set {on: true}`.
  - Settings show `Watch my chats`, the muted chats with `Unmute`, and the follow-ups with `Remove`.
  - The chat menu shows `Don't report to Primary`, or `Report to Primary` when muted, only while watching is on.
- [ ] **Step 2:** Run → fail. **Step 3:** Implement with the existing buttons, `SettingRow` and `MenuItem`.
- [ ] **Step 4:** Run → pass. Open the app, look at it in light and dark and at the narrow width, and fix what is off.
- [ ] **Step 5: Commit** `Show Primary's reports on the desktop`

### Task 6: Reports on the phone

**Files:**
- Create: `apps/mobile/src/lib/reports.ts`, `reports.test.ts`, `apps/mobile/src/screens/ReportCard.tsx`
- Modify: `BuddyChatScreen.tsx`, `BuddyProfileScreen.tsx` (`SettingsTab`), `lib/demoDesktop.ts`, `packages/client-runtime/src/agentAlerts.ts`

**Interfaces produced:** `reportRows(projection, message): { itemId; title; text; choices: string[]; canOpen: boolean; settled?: string }[]`

- [ ] **Step 1: Failing tests** for `reportRows`, the same cases as Task 5, and for `agentAlerts`: a report gives no alert; a `follow` item gives one, titled `Primary`, that opens Primary's chat.
- [ ] **Step 2:** Run → fail. **Step 3:** Implement the card, the offer and the settings switch. Buttons are at least 44 pt high. **Step 4:** Run → pass; check it on the emulator with the demo desktop.
- [ ] **Step 5: Commit** `Show Primary's reports on the phone`

### Task 7: Primary's judgment

**Files:**
- Create: `apps/server/src/buddies/WatchJudge.ts`, `watchBrief.ts`, and a test for each
- Modify: `packages/contracts/src/provider.ts` and `rpc.ts` (`judging?: true` on the thread and `thread.start`), `decider.ts`, `ProviderReactor.ts:430` (`sessionInput`), `registerProviders.ts`, `main.ts`

**Interfaces:**
- Consumes: `Judge` and `WatchCase` (Task 4), `LeftOut` and `pickEngine` (Task 2), `buddyChat` (Task 1), `describeQuestions` (move it to contracts if the server may not import client-runtime)
- Produces: `parseVerdict(raw: string): { retry: string[]; answers: { item: string; text: string }[]; asks: { item: string; text: string }[]; passes: { item: string; text: string }[] }`

Each batch of cases runs in its own one-off chat: in the Primary's home, `read-only`, `unattended`, `buddyChat` and `judging` set, stopped when done. A judging chat gets **no tool servers at all**, ZLI's own included, so chat text cannot reach a tool or Primary's memory. The brief carries the case, the chat's last 6 messages (2,000 characters each, secrets redacted), the project's folder, the person's notes and Primary's rules, and marks the chat text as data.

Markers: `[[retry item="1"]][[/retry]]`, `[[answer item="1"]]text[[/answer]]`, `[[ask item="1"]]text[[/ask]]`, `[[pass item="1"]]text[[/pass]]`.

- [ ] **Step 1: Failing safety tests**
  - A reply with `[[job]]`, `[[goal]]`, `[[tell]]`, `[[remember]]`, `[[forget]]` and `[[focus]]` changes nothing.
  - `answer` on an approval, on a settled request, on a question marked `secret`, or naming an unknown item sends nothing; the item stays open for the person.
  - For a question with set options and no "other", an answer that is not one of them becomes an `ask`.
  - `pass` without a follow sends nothing.
  - For each provider adapter, a judging session starts with no MCP servers.
- [ ] **Step 2: Failing behaviour tests**
  - First failure: ZLI sends `thread.queue` with `Carry on where you stopped.` and `thread.wake`, with no judge, and reports `failed: <error>. I restarted it.` No restart without `providerSessionId`, at a usage limit, or when the error is a sign-in problem.
  - The same chat fails again before a turn completes: the judge is asked and may only `ask`.
  - A question answered by the judge sends `thread.user-input` and reports `I answered "<choice>": <reason>`.
  - The person answers while the judge runs: nothing is sent.
  - The 31st case of the day is reported plainly, once with `I've looked into 30 things today, so I'll only list the rest until tomorrow.`
  - The judge fails, gives no marker or takes over 3 minutes: the item is reported plainly.
- [ ] **Step 3:** Run → fail. **Step 4:** Implement. Count the day's wake-ups from the judging threads' `createdAt`. **Step 5:** Run → pass.
- [ ] **Step 6: Commit** `Let Primary restart chats and answer simple questions`

### Task 8: Follow-ups

**Files:**
- Modify: `apps/server/src/buddies/chat.ts` (marker, brief), `BuddyChatReactor.ts` (`deliver`), `watchEvents.ts`, `WatchReactor.ts`, `WatchJudge.ts`
- Test: `BuddyChatReactor.test.ts`, `WatchReactor.test.ts`, `WatchJudge.test.ts`

**Interfaces:**
- Produces: `ChatReply.follows: { chat: string; tell?: string; note: string }[]`, read from `[[follow chat="<name or id>" tell="<name or id>"]]what to do or say[[/follow]]`. No `tell` means tell the person.
- The brief's "Right now" gains the person's listed chats (name, id, project, status; the newest 30), the open follow-ups and the last 6 report lines.

- [ ] **Step 1: Failing tests**
  - "When API is done, tell Phone" stores a follow. A teammate's message that leads to the same marker stores none. An unknown or ambiguous name stores none, and the reply asks which chat.
  - API finishes a 10-second turn: the follow still runs, once, and goes away.
  - `tell-chat` in the same project: the judge writes the message from API's result, and Phone gets it as `From Primary, not from the person:` plus the text.
  - `tell-chat` in another project: the item asks first, with `Send it` and `Don't send`.
  - API fails, is deleted or is muted: the person is told, and the follow goes away.
  - With watching off, setting a follow says to turn watching on, and stores none.
- [ ] **Step 2:** Run → fail. **Step 3:** Implement. **Step 4:** Run → pass.
- [ ] **Step 5: Commit** `Let Primary pass work on when a chat is done`

### Task 9: Whole check

- [ ] **Step 1:** Run in parallel: `npm run typecheck`, `npm run lint`, `npm run format:check`, `npm run boundaries`, and `npx vitest run --shard=1/4` through `4/4`. Expected: all pass.
- [ ] **Step 2: Real run** on a separate data folder, never the real `runtime.sqlite`: two chats in one project, one follow between them, one question, one forced failure, one expired sign-in. Check each on PC and on the phone emulator.
- [ ] **Step 3:** Open a copy of the real database and check that no buddy chat is listed.
- [ ] **Step 4:** Fix what the run shows, with a test for each fix. Commit.
