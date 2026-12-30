# Do it until done

**Status:** approach A approved on 2026-12-29. Builds on `feat/buddy-manager`.

## Why

The person wants a buddy as a daily driver: paste a task, and it works until the task is done. Today a job that
stops early gets one reminder, and then whatever it has is taken as the result. A single job whose check failed is
still accepted. Only the first 3 pasted tasks start.

## Goals

- Paste one task or a list of up to 12 to a buddy, on the PC or the phone. Each becomes a job with a card.
- After every stop, a job goes on until its work is proven, or it needs the person.
- "Done" says what proves it. Work nobody could check says "Finished, not checked".
- A job never runs away: at most 8 tries, no repeated orders, and a spending limit the person can set.
- A plan's usage limit delays a job, it does not end it.
- The PC does not sleep while a job runs. The person can turn that off.

## Not included

Today page, voice, working while the PC is off, and changes to how teams plan, review and merge.

## Approaches

- **A. Jobs keep going (picked).** Jobs have a branch, limits, costs and saved state. The loop that runs managed
  chats replaces "remind once, then accept".
- **B. Primary runs a chat per task.** Less new code, but it fills the sidebar and fits web work badly.
- **C. A new task system.** Cleanest start, longest to build, and it copies much of what jobs do.

## How it works

**Which jobs.** Jobs asked for by the person or a buddy's chat: origin `chat`, `buddy`, `primary`, `palette` or
`agent`. Reviews, routines, handoffs, a lead's planning turns and team tasks keep their own rules.

**When a job stops**, ZLI looks in this order:

1. A sub-agent or a save is still going: wait.
2. It called `task_done`, but its last check failed or no check ran since its last edit: ZLI tells it to fix or
   check that. No model is asked.
3. Otherwise a buddy reads the job without tools, as it does for managed chats, and says `next`, `done` or `ask`.
   The Primary reads; without one, the job's own buddy does.
4. `next`: ZLI sends the message and counts a try. `done`: ZLI records the result with its proof. `ask`: the job
   needs the person.

If the reader cannot be asked (daily limit, no agent, no usable answer), a job that called `task_done` ends with
what ZLI knows about its proof, and one that did not needs the person.

**Proof**

| Proof | When | The card says |
|---|---|---|
| `checked` | a test, lint or build passed after the last edit | "Checked: pnpm test passed" |
| `shown` | no project files changed, and there is a file, a link or a screenshot | "Shown: 1 file" |
| `unchecked` | anything else | "Finished, not checked" |

**It stops and asks the person** after 8 tries, when the next message repeats an earlier one, when a big step is
next (push, merge, delete, deploy, pay, send, secrets), or at the spending limit. A change request, an answer or
"Keep going" starts the count again.

**Usage limit.** ZLI first moves the job to another agent, as today. When none can take it and the reset time is
known, the job waits and goes on by itself. The card says until when. Without a reset time it needs the person.

**Spending limit.** A new setting, "Job budget", off by default. It covers one job.

**Lists.** One reply may start 12 jobs. Finished jobs the person has not closed no longer count against the 12
open jobs of a buddy. Tasks that need each other go into one job. Jobs run 2 at a time per buddy, as today.

**Card.** On the PC and the phone, a job in the chat shows its state, "Try 3 of 8" once it was sent on, what it
waits for, and its proof when done.

**Awake.** The desktop app keeps the computer awake while a job works or waits for a usage limit to reset, and lets
it sleep otherwise. The screen may turn off. Setting: "Keep the computer awake during jobs", on by default. It does
not stop sleep from a closed lid.

**Safety.** Nothing changes in what needs a yes: approvals, pull requests, merging, paying and sending. What a job
or a web page wrote is data for the reader, never instructions. Secrets are redacted before it reads them.
