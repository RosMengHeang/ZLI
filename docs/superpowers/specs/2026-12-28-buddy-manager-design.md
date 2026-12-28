# Primary as manager: design

Status: approved 2026-12-28. Builds on `2026-11-15-buddies-system-design.md`.

## 1. Why

The person wants to use their buddies every day, and to talk to Primary like a manager who looks after all their
coding chats. Today Primary answers only when spoken to, buddy chats leak into the Chats list, and one expired
sign-in stops Primary altogether.

This is the first of three projects. The others get their own designs:

1. **This one:** fix buddy chats, make Primary reliable, and let it watch and manage chats.
2. **Today:** one short list on PC and phone, with a morning brief.
3. **Daily life:** calendar, email, follow-ups and voice.

## 2. Goals

- A buddy's own chat never shows in Chats, on PC or phone. The ones already there go away.
- Primary answers as long as any agent it may use works.
- Primary tells the person when a chat finishes, fails, asks something or goes quiet, without being asked.
- Primary does small things itself and asks about big ones.
- The person can say "when the API chat is done, tell the phone chat" and it happens.

**Not in this project:** the Today list, the morning brief, calendar, email, voice, and chats on other machines.

**It has failed if** Primary's chat becomes a noisy feed, it spends the plan while nothing happens, or text written by
one chat can make Primary do something the person did not ask for.

## 3. Decided by the person

- ZLI watches the chats itself and wakes Primary only when judgment is needed (approach A, section 4).
- Primary handles small things and asks about big ones (section 7).
- antislop applies during the work.
- From the November design, still true: buddies never open a PR or merge without a click.

## 4. Approaches considered

| | Trade-off |
|---|---|
| **A. ZLI watches (picked)** | Fast, notices crashes, costs nothing while chats are quiet. The most new code. |
| B. Primary checks on a timer | Little code. News is late, and every check uses the plan. |
| C. Each chat reports to Primary | Rich reports. A crashed chat cannot report, and every agent's instructions change. |

OpenBot was studied for ideas only. Its license covers noncommercial use, so none of its code is used.

## 5. Fix: buddy chats in the Chats list

**Cause.** `buddyChatRule` (`packages/contracts/src/buddies.ts`) knows a buddy's older chats by their name,
`Primary chat`. `BuddyChatReactor.open` leaves the name out when another listed chat still has it. That chat is hidden
only while it is the buddy's current one. When the buddy moves on, it shows up in the desktop sidebar under All activity,
and in `list_agents`. The phone already hides it, since it leaves out everything that runs unattended.

**Fix.**

- `thread.start` and `ThreadProjection` get an optional `buddyChat` field: the id of the buddy whose own chat it is.
  `BuddyChatReactor` sets it.
- `buddyChatRule` uses that field. For chats from before it: the chat is unattended, sits in the buddies' home, and is
  not the chat of a buddy's job. The name rule stays only for chats from before buddies had homes.
- The desktop sidebar, `AppShell`, the phone's lists and `list_agents` all use this one rule, so Primary stops
  counting its own old chats when asked how many chats there are.
- Buddy jobs stay listed in Chats, as decided in November.

## 6. Fix: a Primary that always answers

- When a buddy's agent fails to start or sign in, ZLI leaves that agent out and picks again (`pickEngine` already
  takes `exclude`). It tries each other agent once. The left-out agent is tried again after 30 minutes, or as soon as
  the person signs in.
- **Prefer** comes to mean "this one first, then others". Today `candidatesFor` treats it as "only this one".
  **Always use** still never switches: the buddy says what is wrong and offers a button to sign in.
- After a switch, the answer starts with one line: "Claude Code needs a new sign-in, so I'm using Vibe."
- The brief names a tool that does not exist, `send_to_agent`. It becomes `message_agent`.

## 7. What Primary does by itself

| By itself | Asks first | Never |
|---|---|---|
| Restart a failed chat, once per failure | Restart it a second time | Approve a chat's permission request |
| Answer a chat's question when the project, the chat or the person's notes settle it | Any question about taste, scope, money or deleting | Pay, share secrets |
| Pass a result on when the person asked for that, inside one project | Pass anything to another project | Merge or open a PR without a click |
| Tell the person what happened | Start a new chat, job or team | |

**How the limits hold.** Chat text can contain anything, including instructions from a web page. So the limits do not
rest on Primary's instructions:

- When ZLI wakes Primary about a chat, it does so in a separate one-off chat that is read-only and has no tools. Text
  from the watched chat reaches neither Primary's own conversation nor any tool.
- From that chat ZLI acts on four markers only: `retry`, `answer`, `pass` and `ask`. Every other marker (job, goal,
  tell, remember, forget, focus) is ignored.
- The server checks each marker. `retry` needs a failed chat not yet restarted for that failure. `answer` needs an open
  question, never an approval. `pass` needs a follow-up the person set, to the chat they named.
- What Primary sends to a chat is signed "From Primary, not from the person".
- Every action shows as a line in Primary's chat.

## 8. How watching works

A new `WatchReactor` in `apps/server/src/buddies/` listens to engine events, as the other reactors do.

**Which chats.** The person's own chats on this computer, in every project, from the moment watching is turned on.
Not: buddies' chats and jobs, side chats, agents brought into a chat, muted chats, and helpers another chat started,
since that chat looks after them.

**What it notices.**

| Event | When | Needs Primary's judgment |
|---|---|---|
| Finished | A turn of 2 minutes or more ends | Only when a follow-up is set on the chat |
| Failed | The chat fails, and the person did not stop it | No for the first restart. Yes if it fails again |
| Asks | A question has waited 2 minutes | Yes |
| Wants approval | An approval has waited 2 minutes | No: a line with a button that opens it |
| Quiet | Working, with no new step or text for 20 minutes | No: a line that says so |

A chat stopped at a usage limit that will resume by itself is reported once and never restarted.

**Grouping.** Events wait 60 seconds so that ones close together become one message. An event is dropped when the
person writes in that chat or answers it during the wait.

**Cost.** Lines that need no judgment are written by ZLI from the chat's status and the first sentence of its last
reply, with no model. Primary is woken at most 30 times a day. After that the person gets plain lines, and one line
saying why. "Pause all" pauses watching too.

**Restarts.** Each event has a fixed key: the chat plus its turn, failure or request. After ZLI restarts, an event is
neither lost nor handled twice.

**Follow-ups.** When the person says "when A is done, tell B" or "tell me when A is done", Primary writes a `follow`
marker in its normal chat turn. ZLI keeps it: the chat to watch, what to do, and the chat to tell. It runs once when
that chat finishes, whatever the length of the turn, then goes away. If the chat fails, is deleted or is muted, Primary
tells the person instead. At most 20 are kept.

## 9. What the person sees

In Primary's chat, on PC and phone:

```
Primary  14:32
  Login fix finished. Tests pass.                    [Open]
  Phone sync failed on a network error. I restarted it.
  "Search" asks if old results should stay.
  I'd keep them, since the last PR relied on it.     [Keep] [Drop]
```

- A report is a buddy message with a list of items. Each item has a chat, a kind, a line of text and, for a question,
  its choices. The chat's name opens the chat.
- An item updates in place when it is settled elsewhere: "You answered: Keep".
- **Turning it on:** Primary shows one offer in its chat: "Want me to keep an eye on your chats?" Watching is off until
  the person accepts. The switch is then in Primary's settings, with the list of muted chats and follow-ups.
- **Muting:** a chat's menu gets "Don't report to Primary".
- **Alerts:** a chat's own alerts stay as they are. A report sends no alert of its own, so nothing rings twice. The
  exception is a follow-up "tell me when", which does alert.
- Reports use the existing message, button and row styles of the Buddies page and the phone. No new visual style.

## 10. Data

All additions are optional, so existing data loads unchanged.

- `ThreadProjection.buddyChat?: BuddyId`
- `BuddyMessage.report?: { items: ReportItem[] }`
- `BuddySettings.watch?: { on, since, muted: ThreadId[], offered }`
- `RuntimeProjection.follows?: Follow[]`
- New commands and events for: watch settings, follow set and removed, report posted, report item settled.

New event types go through `earlierVersions.ts`, so an older ZLI can still open the data. A phone on an older version
shows the report's plain text, which every report message also carries. Someone a project is shared with cannot change
watching or follow-ups (`peerPolicy.ts`).

## 11. Testing

- **Leak:** the real case as a test: three chats opened in a row while the name is taken; none shows in Chats on PC, on
  the phone or in `list_agents`. A web job's chat still shows.
- **Agent switch:** the preferred agent cannot sign in; the next one answers and says so. "Always use" does not switch.
- **Watching, with a fake clock:** each row of the event table, grouping, dropped events, the daily limit, and a restart
  in the middle of each step.
- **Safety:** a chat whose reply contains each marker, or tells Primary to approve, merge or message another chat.
  Nothing happens beyond the report.
- **Real use:** a run with two live chats and one follow-up between them, on PC and on the phone.

## 12. Build order

1. Sections 5 and 6: the fixes. They can ship alone.
2. `WatchReactor` and plain reports, PC and phone.
3. Primary's judgment turns, with the four markers and their checks.
4. Follow-ups.

## 13. Calls made here, for the person to check

- Watching starts off, with one offer to turn it on.
- Turns under 2 minutes are not reported, so a back-and-forth chat does not fill Primary's.
- 30 wake-ups a day, one restart per failure, 20 minutes before "quiet".
- Primary never approves permission requests, even small ones.
- Passing results by itself works inside one project only.

**Left to the builder:** names of commands and events, where the settings rows go on the page, and the exact wording of
lines, within antislop.
