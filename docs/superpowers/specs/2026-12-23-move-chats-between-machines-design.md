# Move chats between machines

Date: 2026-12-23 · Branch: `zli/chat-32180d` · Status: approved, first version built

## Intent

A person's work should not be tied to one computer. They start a chat on this computer, move it to a sandbox or
another computer they own, and bring it back, with the files as they were and an agent that can really run there.

The machines are not alike. One has Claude Code signed in, another only Codex, a third a different version, model list
or operating system. That is the normal case here, not an error at the end.

What they asked for: projects that work on a sandbox, this computer or another computer they own; moving between them;
care for machines with different agents; and better security, speed and ease than other tools.

## What exists today (main at 738afa77)

- `apps/desktop/src/machines`: Linux over SSH, InstaBox and Boat.dev sandboxes, and paired ZLI desktops on Windows,
  macOS and Linux. The main process holds a separate runtime client for each machine; the window shows one at a time.
- Each runtime reports its agents as `ProviderDiscovery`: installed, version, models, reasoning levels, sign-in, and why
  the last run failed.
- `TurnCheckpoints` saves the files as Git trees around every turn, leaving out very large untracked files.
- `sessions/handoff.ts` writes the brief a different agent reads when it takes over a chat.
- `zli.json` setup commands run only after the person trusts their exact hash.
- Nothing moves a project or a chat.

`feat/native-sandboxes` is adding about 15 sandbox providers and editing the machine switcher, machine store and new
agent dialog. This work goes in new files and touches those as little as possible.

## Goals

1. Move a Git-backed chat to any machine ZLI has full access to, and back.
2. Before anything is sent, show whether the chat's agent can run there and offer a fix for each problem.
3. Exactly one copy accepts messages. A failed move never loses work.
4. Committed, staged, unstaged and untracked work arrives as it was.
5. The destination needs no GitHub login and opens no port.
6. A machine that has been taken over cannot run code on, or overwrite work on, the computer a chat returns to.

## Non-goals for this part

- Moving a turn while it runs. ZLI waits for it to end, or the person stops it.
- Moving running processes, terminals, dev servers, browser tabs, or sandbox memory.
- Copying agent sign-ins, API keys, SSH keys, MCP servers, plugins or skills.
- Folders without Git, submodules with changes, buddies, team jobs, and huddles. Each is refused with its reason.
- Moving to someone else's computer under a project-only sharing grant.

## Anti-goals

- Saying "moved" when the agent cannot start there.
- Changing the agent, model or permission without the person choosing it.
- Two live copies of one chat.
- A list of technical warnings the person must understand before pressing the button.

## Approaches

**A. Move first, through the main process (chosen).** The main process already talks to every
machine, so it can pass a package from one runtime to another. The window stays as it is and opens the destination at
the end. Useful soonest, mostly new files, little overlap with the sandbox branch. Data passes through this computer,
so moving between two remote machines uses this computer's connection twice.

**B. All machines in one window first.** The best final experience, but about 50 places in the web app read one
runtime, and it overlaps the sandbox branch. The person waits longest for the first useful result.

**C. Push to GitHub and clone there.** Least code. It puts unfinished work on a remote, needs a GitHub login in every
sandbox, and loses staged and ignored state.

A comes first and B follows it. This replaces the order suggested earlier in chat, which put B first.

## What the person sees

**Move to…** is in the chat's menu and the command menu.

```
Move "Fix login timeout"                                   x

  To
  (•) Studio Mac      Connected     Ready
  ( ) InstaBox        Paused        Will wake up
  ( ) devbox          Connected     Claude Code is not signed in

  Agent on Studio Mac
  Claude Code · Opus 5.6 · High            same as now   [Change]

  Moves     3 commits, 7 changed files, 42 messages (2.1 MB)
  Stays     .env.local, node_modules                     [Choose]

                                        [Cancel]  [Move chat]
```

Pressing **Move chat** closes the dialog. The chat shows one line with the current step: Waiting for the turn to end,
Sending 1.2 of 2.1 MB, Setting up, Starting Claude Code. **Cancel** works until the destination takes over.

Afterwards the old chat is read-only and says "This chat is on Studio Mac", with **Open** and **Bring back**.

## Machines with different agents

The check compares the chat with what the destination reports now. It refreshes discovery first, because a saved answer
may be old.

| On the destination | What ZLI offers |
|---|---|
| Same agent, signed in, has the model | Ready. Nothing to choose. |
| Not signed in | **Sign in on <machine>**, in a terminal there. The check updates itself when done. |
| Not installed | **Install on <machine>**, or pick another agent that is ready there. |
| Model missing | Pick from the models that machine has. ZLI preselects none. |
| Reasoning level missing | Uses the model's default there and says so before the move. |
| Last run said no plan | Shows the agent's own words and offers another agent. |
| Sign-in cannot be read | "Could not check the sign-in." The move is allowed, and the agent's start is the test. |
| Custom ACP agent not set up there | Pick another agent. Its launch command is not copied. |
| No agent ready | The move is held until one is. |

Permission mode stays the same or becomes stricter, never looser.

**What the agent remembers.** Two levels, stated in the dialog when it is not the first:

1. **Full memory.** The agent's own session file moves and the agent resumes from it. Only for the same agent, when a
   test proves that agent and version can resume a moved session, including under another folder path.
2. **Conversation brief.** Any agent reads ZLI's existing takeover brief: the messages, what changed, and what ZLI
   checked. Older messages that do not fit are counted, and the whole chat stays visible to the person.

The brief ships for every agent. Full memory is added one agent at a time, starting with Claude Code and Codex, after a
spike on Windows, macOS and Linux. If a resume fails, ZLI uses the brief and says so in the chat.

**Different systems.** Before sending, ZLI checks tracked and moved paths against the destination: names Windows
refuses, names that differ only by case, long paths, and links. A conflict is named and stops the move. Git stores the
content, so line endings follow the repository's own rules. The agent is told the new system, folder and machine.

## How a move works

A coordinator in the desktop main process drives both runtimes. Each step has the move's id and can be repeated safely.

1. **Check.** Agent, disk space, Git, paths, project match, package size. Nothing changes.
2. **Lock.** The source finishes its turn, then refuses new messages for this chat. Queued messages move too.
   If another live chat shares the worktree, the move is refused and names that chat.
3. **Pack.** One Git bundle under `refs/zli/moves/<id>`: the commits the destination lacks, and separate commits for
   the staged and the working files. A separate file holds the chat, checked against a schema.
4. **Send.** 1 MiB chunks over the existing machine connection, each with its offset; a SHA-256 for the whole file.
   A dropped link continues at the last saved chunk.
5. **Prepare.** The destination checks the hash and Git objects, creates a new worktree, and compares its file tree
   with the source's. Setup commands follow the existing trust rule. The chat is there but takes no messages.
6. **Hand over.** The source records "departed to <machine>" on disk, then the destination becomes live. That order
   means a crash can leave no live copy for a moment, but never two.
7. **Start.** The agent starts at the person's next message, or at once when messages were queued.

**After a crash.** Both sides keep the move's state in their runtime database. On the next connection the coordinator
asks both and finishes or undoes the move. Before step 6 the source unlocks. From step 6 on the destination wins.
If the destination cannot be reached, **Continue here from before the move** starts a new, separate chat after saying
that later work on the other machine is not included. The departed chat itself is never revived without an answer.

**Project match.** A project on the destination is the same one when its remote address, without any login in it, and
its first commit both match. If none matches, ZLI creates the project from the bundle under `~/zli-projects/<name>`.
If several match, the person picks.

**Coming back.** The work returns to the original worktree only if that folder is unchanged since the chat left, and
only by moving the branch forward. Otherwise it gets a new worktree and both versions are kept.

## Security

- Everything in a package is untrusted, above all when it returns from a sandbox. Sizes, counts and schemas are checked
  before use, and Git runs with object checks on.
- Git config, hooks, credentials and remotes with logins never move. Import runs with hooks, file monitors and external
  filters off. Refs outside `refs/zli/moves/<id>` are refused. File writes use the existing confined-path check.
- A returned chat cannot raise its permission mode or trust setup commands. Changed `zli.json` commands ask again.
- Returned chat text is shown as text, and an agent that reads it gets it marked as data from another machine.
- Files Git ignores, such as `.env`, stay unless the person ticks each one. They are sent last, written readable only by
  the user, kept out of logs and bundles, and never ticked by default. ZLI does not search other files for secrets, so
  the dialog says that committed and untracked files are sent as they are.
- Packages are deleted at both ends once the move ends, and leftovers are swept at start.
- New `machine.move.*` commands are accepted only over SSH machines and full-access pairing. Project-only grants, phones
  and agents cannot start or accept a move.
- The first move to each machine names who runs it. For a cloud sandbox it says the code will be stored by that company.

## Performance

Measured in a repeatable benchmark, on a repository with 20,000 files and a 100 Mbit/s link with 40 ms delay:

- The check answers in under 1 second on a connected machine.
- A second move with up to 5 MB of changes is ready in under 5 seconds, not counting project setup or sandbox wake-up.
- Packing and receiving stream to disk and add at most 64 MB of memory at each end.
- Typing in a terminal on the same connection stays under 100 ms slower while a package is sent.

These are targets, not results. A first move depends on repository size and upload speed, so the dialog shows its size.
Packages over 2 GiB are refused with advice to clone the project there first.

## Parts

| Part | Where | Job |
|---|---|---|
| Move contracts | `packages/contracts/src/move.ts` | Package schema, states, commands, limits |
| Agent fit | `packages/client-runtime/src/agentFit.ts` | Compares a chat with a machine's agents. No I/O |
| Git package | `apps/server/src/move/GitPackage.ts` | Pack and apply work |
| Chat package | `apps/server/src/move/ChatPackage.ts` | Export and import a chat |
| Move service | `apps/server/src/move/MoveService.ts` | Lock, states, transfer, recovery on one runtime |
| Coordinator | `apps/desktop/src/machines/move/MoveCoordinator.ts` | Drives two runtimes, resumes after a crash |
| Move dialog | `apps/web/src/machines/MoveDialog.tsx` | Choose, fix, move |

## Proof before release

- Agent fit: a table test of every row above, and every pair of permission modes.
- Git: staged, unstaged, untracked, deleted, renamed, binary, executable and link files, on all three systems.
- A crash at every step on either side: one live copy at most, no lost work, and recovery without help.
- Hostile packages: path escapes, links, hooks, filters, wrong hashes, oversized data, extra refs, raised permissions.
- Real moves: Windows to Linux over SSH and back, macOS to Windows by pairing, and one real sandbox.
- Same agent, different agent, signed-out agent, and a missing agent, each on a real machine.

## Build order

1. Contracts, agent fit and Git package, with tests. No visible change.
2. Move service and coordinator, with the crash and hostile-package tests.
3. Dialog and read-only departed chat. First usable version, with the brief.
4. Spike, then full memory for Claude Code and Codex.

Later, each with its own design:

- **Work comes home after every turn.** Saved turns are sent back automatically, so losing a sandbox costs at most the
  current turn. This is next, because until it exists a deleted sandbox takes the work done there with it.
- **All machines in one window**, with a **Run on** choice for new chats.
- **Race a task** on several machines and keep the best result, and pick a machine by what the work needs.

## My calls, open to change

- A new worktree on the destination, never the person's own checkout there.
- The window opens the destination when a move finishes, unless the person is typing.
- Wake a paused sandbox only after **Move chat** is pressed, since it can cost money.
- `zli-projects` in the home folder for projects the destination does not have.

## What the build does differently

- An agent's memory moves for Claude Code and Codex, when the agent on the other machine is the same one. The session file
  is cleaned at both ends, gets an id chosen by the destination, and is opened as a fork. Any other case, or a refused
  session, uses the brief: the agent reads the chat as text.
- What does not travel with the memory: transcripts of Claude Code's sub-agents, its separate `tool-results` files, and
  Codex sessions kept in a paged history.
- Attachments and visuals go along. Each one is checked by hash, type and size before the chat leaves its source.
- All messages and steps go along. The newest are loaded at once and older ones go straight to the archive.
- The agent starts as soon as the chat arrives, not at the next message.
- Queued messages go along and start on arrival. They lose any permission mode chosen on the source.
- A move asked for while the agent works waits for the turn to end. The person can keep writing meanwhile.
- Picking a machine that is not connected, or a paused sandbox, connects or resumes it.
- The destination starts writing the project's files while the source still packs. Coming home reuses the old folder when
  its files still match, so no second copy is written.

Proof with real agents, on Windows: Claude Code 2.1.355 kept its memory there and back through the move service. Codex
0.180.0 opened a moved session with its conversation and new folder; no model turn was run, for want of a login.

Measured on one Windows laptop, both ends on the same disk, 20,000 files of about 1 KB, 40 changed, no network, three
runs with the computer quiet: 3.9, 4.7 and 5.2 s there, 2.7, 2.7 and 2.9 s home. On the same computer under load, going
there took 5.8 to 7.5 s, and 8.0 to 8.5 s before the early start. So the 5 second target is met on a quiet computer, just
about, and missed on a busy one: writing the files is most of it. The early start begins
once the person has agreed to the move, so it gains more when the agent still has a turn to finish.

Not tested: a real cloud sandbox, a machine over SSH, macOS, Linux, a slow connection.
