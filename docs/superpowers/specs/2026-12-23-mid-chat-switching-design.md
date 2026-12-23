# Switch agent, reasoning and permission mid-chat, with a better handoff

Status: approved 2026-12-23. Revised the same day: the desktop now keeps every waiting switch, files move with it, and the handoff text is the one `main` gained in the meantime.

## Intent

A person should be able to change who is working and how, at any point in a chat, on the desktop or the phone. An agent that takes over should know what was done, not only what was said.

The person asked for: a better handoff when switching agent; agent, reasoning and permission changes mid-chat; the choice between waiting and switching at once; no server changes; the same on mobile.

## Today

- Desktop: other agents are offered only when the chat is idle with nothing queued (`switchable` in `ChatView.tsx`).
- Desktop and phone: reasoning and permission can be picked during a reply. They go out with the next message, and nothing says so.
- Phone: it treats each agent's part of a switched chat as a separate conversation.
- Phone on `main`: a chat that is idle can move, but the new agent starts without the conversation and the old one keeps running.

## Goals

1. All three controls work during a reply, on desktop and phone.
2. The screen says when a change takes effect, with **Switch now** and **Cancel**.
3. The next agent gets a work record as well as the chat text.
4. A switched chat reads as one conversation on the phone, as it does on the desktop.

## Not included

- Any change in `v2/apps/server` or the phone command allowlist.
- An extra agent turn to write a summary.

## Approaches

- **Server holds the switch.** It would work with every window closed, but needs server changes. Ruled out by the person.
- **Desktop chat window only.** Smallest change, but the phone gets nothing. Ruled out by the person.
- **Outgoing agent writes the handoff.** Costs a turn, and fails when that agent is out of quota, signed out or stuck.
- **Shared client code (chosen).** Desktop and phone both already have the chat's steps and may already send every command a switch needs: `thread.start`, `thread.stop`, `thread.interrupt` and `thread.queue` with `context`. The logic goes in `v2/packages/client-runtime`, which both apps use.

## Behaviour

### Waiting

A pick made during a reply shows a line above the message box:

    Switches to Codex · GPT-5 · High when this reply ends    [Switch now] [Cancel]

- **Agent:** switches once the reply and any messages already queued are done. The new agent starts idle and reads the handoff with the next message, as today.
- **Reasoning or permission:** applies to the next message. Messages already queued keep the settings they were sent with.
- Text sent while an agent switch waits is held, shown with the waiting line, and goes to the new agent with its files.
- The new agent keeps the chat's reasoning level when its model offers that level, and otherwise starts on its own.
- The chat keeps the name the person gave it, unless another agent took that name in the meantime.
- While a switch waits, the reasoning picker shows the levels of the agent it goes to.
- Files and chips not sent yet follow the chat into the new message box, as its text does.
- Picking again replaces the waiting change. Picking the current settings clears it.
- When the chat is idle, changes behave as they do now.

### Switch now

- **Agent:** stop the current agent, start the new one, then send "Continue from where the last agent stopped" with the handoff. Any held messages are sent in its place. Queued messages move to the new agent in order, with their files.
- **Reasoning or permission:** queue "Continue where you left off" with the new settings, then interrupt the reply. It is not sent as a steer, because an agent that takes messages mid-reply would keep its old reasoning level.
- With messages queued, a reasoning-only change has no **Switch now**, since those messages would run first at their own level.
- If the agent waits on an approval, **Switch now** drops that request. The new agent asks again if it needs to.
- Edits already on disk stay.

### Permission

- A switch to another agent keeps the chat's permission mode unless the person picks another. It never becomes looser on its own.
- Agents that cannot change permission during a session show the control as fixed, as today.

### Failure

- The new agent's install and sign-in state is checked before the current agent is stopped.
- If the new agent still fails to start, the chat goes back to the previous agent, which can resume.
- A failed switch stays above the message box with the reason, the messages it holds, **Try again** and **Cancel**. Cancel puts the messages and files back in the message box of the device it was pressed on. The person can also carry on with the current agent.
- If the new agent runs but a message could not be sent, trying again sends only what is left.
- A switch that is under way cannot be cancelled.
- A chat that moves to another machine keeps its agent. A waiting switch stops with that reason and keeps its messages.
- Each step checks that the chat is still on the agent the switch was made for. If another device already switched it, the waiting change is dropped.

## Handoff

The new agent reads the handoff that a switch in an idle chat already sends (`takeoverContext` in `web/src/sessions/handoff.ts`): the branch and its Git state, the conversation, the files changed and the commands that still fail, with secrets removed. A chat compacted into a summary hands over the summary and what came after it.

Two things are new:

- When the reply was cut off, the record names the step that was running, so the next agent checks what it left behind.
- A phone cannot write this text itself, since it does not have every step. It asks the desktop for it before the first message to an agent that took a chat over.

## Structure

- `client-runtime/src/chatSwitch.ts`: the waiting switches and the runner that carries them out.
- `contracts/src/chatSwitch.ts`: the shapes the window, the desktop's main process and the phone exchange.
- The desktop window keeps every waiting switch, the phones' ones too, in IndexedDB, and runs them above the chats, so one happens even when its chat is not on screen. Each machine the window can show has its own list.
- A window hidden in the tray draws no frames, so `runtimeStore.followHidden` keeps updates coming while a switch waits.
- `desktop/src/remote/SwitchRelay.ts` passes a phone's request to the window and the window's list to the phones. It also reads the files of a queued message, and only paths the runtime recorded on one.
- The phone gateway takes `gateway.switch` and `gateway.switches.follow`. It says so when a phone connects, and sends its own messages only to phones that asked, because older phones close the connection on messages they do not know. Phones now skip those instead.
- A reasoning or permission pick is not saved. It lives in the message box until the next message, as before.
- `ChatView.tsx` and `Composer.tsx` on desktop, `Composer.tsx` and `AgentScreen.tsx` on the phone, show the line and controls.

## Limits

- The desktop app has to be running, as for any agent. A switch still waiting when it quits happens when it is next opened.
- Switches wait while the window shows another machine. A phone that asks for one then is told so.
- A phone on an older desktop keeps the switch it had: only while the chat is idle, and without the conversation.
- With messages queued, a reasoning-only change waits for them.

## Checks

- Unit tests for the cut-off step in the work record.
- Unit tests for each switch step: waiting, queued messages, approval open, failed start, reload, another device switching first.
- Component tests for the waiting line on desktop.
- The phone command policy accepts every command the switch sends.
- `pnpm run verify`, then a real switch in the desktop app and on a phone emulator.

## Left to the builder

Exact spacing and icons, following `DESIGN.md`. File names if a better fit exists.
