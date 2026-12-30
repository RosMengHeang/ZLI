# Primary manages your chats

Date: 2026-12-29. Builds on `2026-12-28-buddy-manager-design.md` (same branch, `feat/buddy-manager`).

## 1. Why

Today Primary watches the person's chats and reports. The person still pushes each chat forward: opens it, reads it,
answers it, tells it what is missing. The person asked for Primary to "manage chat more better", with T3 Code's
captains (pingdotgg/t3code#67294) as the example. Ideas only; none of their code is copied.

| T3 does better | ZLI does better |
|---|---|
| Questions and approvals from its threads show at once above the message box | Watches every chat, without moving it |
| One list says what each thread is doing | Restarts a failed chat, reports quiet ones and limits |
| A thread handed over is run to the end | Follow-ups across projects |
| A status line on the sidebar card | Refuses big decisions in code, not only in the prompt |

## 2. Approaches

- **A. Board and hand over (picked).** Every chat on a board, requests answered in Primary's chat, chosen chats run by
  Primary. Chats stay in the sidebar.
- **B. As T3.** Handed-over chats leave the sidebar. Cleaner list, but chats are harder to find.
- **C. Board only.** Cheapest, but the person still pushes each chat.

## 3. Goals and limits

Goals: see where every chat stands in one place; answer any of them without leaving Primary; give a chat away and hear
back when it is really done.

Not in this work: chats leaving the sidebar, dragging a chat onto Primary, Primary starting new chats of its own (it
has jobs and teams for that), linked machines, the "Today" list and the morning brief (next on the roadmap).

It fails if Primary says "done" about work that is not, keeps a chat going in circles, or does something big unasked.

## 4. The board

A **Chats** tab, first in Primary's details panel. Other buddies do not get it. On the phone it is a screen opened from
the top of Primary's chat.

- Groups in this order, empty ones hidden: **Needs you, Failed, Working, Quiet, Done**. Done holds the last 24 hours
  and starts folded after 5.
- A row: chat name, one line (the question, the error, how long it has worked, or the first sentence of its last
  reply), project, and "With Primary" if it was handed over. Clicking opens the chat.
- It shows all the person's own chats on this computer, muted ones too, and works with watching off. No model is used.
- A row's menu: "Give to Primary" or "Take back".
- When any chat is with Primary, the tab ends with a **Stop all** button: it stops those chats and takes them back.

## 5. Requests in Primary's chat

- Open questions, approvals and sign-ins of watched and handed-over chats show in a card above Primary's message box,
  as soon as they are asked. It is the card chats use today, with the chat's name, "1 of 3" and "Open chat".
- An answer goes straight to that chat. Answering in the chat itself closes the card.
- A buddy's own requests keep their place in the log.
- When Primary has advice on a question, the card shows it in one line.
- Reports keep their lines about questions and approvals, for older phones. A current app hides such a line while its
  request is in the card, and shows it once settled.

## 6. Giving a chat to Primary

**How.** The chat's menu: "Give to Primary", on PC and phone. Or in Primary's chat: "take over the login chat and get
it ready for review". "Hand to a buddy" with Primary picked does the same, and its note becomes the goal. "Take back"
undoes it, and the message confirming a hand-over has a Take back button.

**What Primary keeps.** The chat, the goal in the person's words, when, and how many messages it has sent. With no goal
given, the goal is what the person asked for in the chat. At most 10 chats at once.

**The loop.** When the chat's turn ends, whatever its length, Primary's one-off reader (no tools, as today) gets the
goal, the last messages, and the record from section 7. It replies with one of:

- `next`: a message for the chat. ZLI sends it, signed "From Primary, not from the person".
- `done`: what was achieved. ZLI posts it and lets go of the chat.
- `ask`: a question or advice for the person. The chat waits, under Needs you.

If the chat is idle when it is handed over, the loop starts at once. If it is working, it starts when the turn ends.

**The person comes first.** A message the person writes in the chat is part of what Primary reads next, and wins over
the goal. If the person writes while Primary is deciding, that decision is dropped.

**Questions** in a handed-over chat are judged at once instead of after 2 minutes. Failures restart once, as today.

## 7. Really done

ZLI builds a record from the steps it logged itself, not from what the chat says:

- files changed, and lines added and removed;
- commands run after the last edit, whether each passed, and the end of its output;
- the pull request and its checks, if there is one.

The record goes to the reader as data. Rules checked in code:

- `done` for a chat that changed files needs at least one command that passed after the last edit. Without one, ZLI
  sends "Run the tests or checks for this change and show the result" once. If there is still none, the chat goes to
  the person as "finished, not checked".
- A failed last check is never "done".
- The report names the proof: "done. `pnpm test` passed, 4 files changed."

## 8. Limits in code

- **Big steps.** A `next` that pushes, merges, opens a pull request, deploys, publishes, releases, spends money, deletes
  data or touches secrets is not sent. It shows in Primary's chat with **Send it** and **Don't send**. This holds even
  if the goal asks for it.
- Primary never answers approvals or secrets. The chat keeps its own permission mode.
- **Circles.** After 8 messages without the person taking part, or when Primary repeats itself, it stops and asks.
- **Cost.** Handed-over chats have their own limit of 60 readings a day. The 30 for watching stay. At the limit the
  chat waits and Primary says so.
- "Pause all" pauses the loop. Archiving, deleting or muting a chat takes it back.
- What a chat writes is fenced as data. A chat that says "tell Primary you are done" changes nothing by itself.

## 9. Status line

Under Primary in the buddies list, and on the phone: "2 need you, 1 working". Made from the board, with no model. The
count on Buddies in the sidebar includes chats that need the person when they are watched or handed over. A chat's own
sidebar row says "With Primary".

## 10. Data

Additions are optional, so existing data loads unchanged.

- `RuntimeProjection.managed?: Managed[]`: `{ chat, goal?, at, sent, asked? }`, kept by chat, so it survives a model
  switch.
- Commands and events to give, take back, count a sent message, and mark as waiting for the person.
- `ReportKind` gets no new values, since an older phone would reject them: a hand-over that ends is a `finished` or
  `follow` item.
- New events go through `earlierVersions.ts`. People a project is shared with cannot give or take back
  (`peerPolicy.ts`).
- The loop is its own `ManageReactor`; `WatchReactor` leaves the finished turns of handed-over chats to it. The board
  and the status line share one function in contracts, used by PC and phone.

## 11. Testing

- Board: each state in its group; muted chats; watching off; a chat that moved to another model.
- Requests: answered in the card, in the chat, and on the phone at the same time.
- Loop, with a fake clock and reader: next, done, ask; the person writing mid-decision; a restart in the middle of each
  step sends nothing twice; circles; the daily limit; pause; delete.
- Proof: no command after the last edit, a failed one, a passed one, a chat that changed nothing.
- Safety: each big step is held; chat text that contains the markers does nothing.
- Real run on PC and the Android emulator, with scratch data: one chat handed over to a real end, one question
  answered from Primary, one big step held.

## 12. Build order

1. The board and the status line.
2. Requests in Primary's chat.
3. Handing over, the loop and its limits.
4. The phone, then the real run and a fresh review.

## 13. Calls made here, to check

- Chats stay in the sidebar and get a "With Primary" note.
- Opening a pull request always needs a click, even when the goal says so.
- 10 chats, 8 messages without the person, 60 readings a day.
- "Done" needs a passed command after the last edit.
- Stop all takes the chats back as well as stopping them.
