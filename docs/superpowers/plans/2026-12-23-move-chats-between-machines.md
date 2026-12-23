# Move Chats Between Machines Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Move a Git-backed chat with its files to another machine and back, onto an agent that can really run there.

**Architecture:** Each runtime gets a `MoveService` that locks, packs, receives, prepares, departs and activates. A
`MoveCoordinator` in the desktop main process drives two runtimes through `machine.move.*` commands on the connections
it already holds. The destination imports the chat as history and starts a new agent that `continues` it, so ZLI's
existing takeover brief carries the conversation to any agent.

**Tech Stack:** TypeScript, zod, vitest, Git CLI, Electron main process, React.

**Spec:** `docs/superpowers/specs/2026-12-23-move-chats-between-machines-design.md`

## Global Constraints

- One live copy: the source records "departed" before the destination is activated.
- Chunks are 1 MiB. Packages over 2 GiB are refused. The whole package has a SHA-256.
- Refs only under `refs/zli/moves/<id>`. Hooks, file monitors and external filters are off during import.
- Ignored files move only when ticked, and never appear in logs. Sign-ins, keys and Git config never move.
- Permission mode never becomes looser. Agent and model never change without the person's choice.
- Project-only grants, phones and agents cannot use `machine.move.*`.
- New code goes in new files where possible; `feat/native-sandboxes` is editing the machine switcher and dialogs.

## Review Focus

1. The app closes between "departed" and "activated": the next connection finishes the move.
2. The destination has the branch checked out already: the move uses another branch name and says which.
3. The same chat comes home after the folder here changed: both versions are kept.
4. The agent is signed out between the check and the start: the chat is there, with the agent's own error.
5. A package from a sandbox holds links or paths outside the folder: refused, and nothing is written.

## Tasks

### Task 1: Contracts and agent fit
Files: `packages/contracts/src/move.ts`, `packages/client-runtime/src/agentFit.ts`, tests beside each; `rpc.ts`,
`events.ts`, `provider.ts`, `machines.ts` (allowlist).
Produces: `MoveCommand`, `ThreadMove`, `MoveSource`, `MoveTarget`, `MoveAgentChoice`;
`agentFit(wanted, providers): AgentFit`.
- [ ] Table test of every agent row in the spec, then `agentFit`.
- [ ] Test that peers with a project grant and phones are refused every `machine.move.*` command.

### Task 2: Git package
Files: `apps/server/src/move/GitPackage.ts` and test.
Produces: `describeWork`, `packWork`, `importWork`, `returnWork`.
- [ ] Round-trip tests: staged, unstaged, untracked, deleted, renamed, binary, executable.
- [ ] Hostile tests: hook, filter, unexpected ref, damaged bundle.

### Task 3: Chat package and lock
Files: `apps/server/src/move/ChatPackage.ts`, `packageFile.ts`; decider and projector cases `thread.move.set`,
`thread.import`.
- [ ] A locked or departed chat refuses send, queue, steer and wake. Import twice gives one copy of each message.

### Task 4: Move service
Files: `apps/server/src/move/MoveService.ts` and test; `rpc/Server.ts`, `main.ts`.
- [ ] Two real runtimes in one test: move there, work there, move back.
- [ ] Repeat every step twice; crash after each step by building a new service on the same data.

### Task 5: Coordinator
Files: `apps/desktop/src/machines/move/MoveCoordinator.ts`, `MoveJournal.ts` and tests; `machineIpc.ts`,
`machineBridge.ts`, `main.ts`.
- [ ] Stop at every step on either side, then recover: at most one live copy, no lost work.

### Task 6: Dialog and departed chat
Files: `apps/web/src/machines/MoveDialog.tsx`, `MoveNotice.tsx` and tests; `AppShell.tsx`, `ChatView.tsx`.
- [ ] Each agent problem shows its fix. **Move chat** is off until an agent is ready.
- [ ] A departed chat shows where it went, with **Open** and **Bring back**, and has no message box.

### Task 7: Whole check
- [ ] Typecheck, lint, boundaries, all tests, and the performance benchmark.

Full memory for Claude Code and Codex has its own plan after a spike.
