import {
  type BuddyCommand,
  type BuddyGroup,
  type BuddyProjection,
  buddyNamed,
  buddyWorkRule,
  dependentsOf,
  findBuddy,
  firstSentence,
  type GoalProjection,
  groupTargets,
  isBuddyHome,
  isBusyTask,
  isOpenTask,
  isTeam,
  MANAGE,
  MAX_BUDDIES,
  MAX_GOAL,
  MAX_GROUPS,
  MAX_HANDOFF_DEPTH,
  MAX_OPEN_JOBS,
  MAX_TEAM_TASKS,
  mutedAs,
  ownChat,
  type RuntimeProjection,
  screenNote,
  type TaskProjection,
  type TaskStatus,
  type TeamPlanTask,
  type TeamState,
  taskSpend,
  teamDefaults,
  teamTargets,
  WATCH,
} from "@zli-v2/contracts";

import { type DomainDecision, DomainError } from "./decider.js";

/** Statuses a job can move to from each status, for the reactor's own updates. */
const ALLOWED: Record<TaskStatus, readonly TaskStatus[]> = {
  queued: ["preparing", "working", "failed", "stopped"],
  preparing: ["working", "failed", "stopped", "queued"],
  working: ["needs_you", "ready", "failed", "stopped"],
  needs_you: ["working", "ready", "failed", "stopped"],
  ready: ["working", "needs_you", "failed"],
  shipped: [],
  closed: [],
  failed: ["working", "queued"],
  stopped: ["working", "queued"],
  cancelled: [],
};

/** The id of one buddy's copy of a team chat message. */
export function teamCopyId(messageId: string, buddyId: string): string {
  return `${messageId}:${buddyId}`;
}

export function decideBuddy(projection: RuntimeProjection, command: BuddyCommand): DomainDecision[] {
  switch (command.type) {
    case "buddy.create": {
      const live = (projection.buddies ?? []).filter((buddy) => !buddy.archived);
      if (findBuddy(projection, command.buddy.buddyId))
        throw new DomainError("buddy_exists", `Buddy already exists: ${command.buddy.buddyId}`);
      if (live.length >= MAX_BUDDIES)
        throw new DomainError("buddy_limit", `A team has at most ${MAX_BUDDIES} buddies.`);
      if (buddyNamed(projection, command.buddy.name))
        throw new DomainError("buddy_name_taken", `Another buddy is already called ${command.buddy.name}.`);
      const hasPrimary = live.some((buddy) => buddy.role === "primary");
      // Exactly one Primary: the first buddy becomes it, and a second one asked for joins as a buddy.
      const role = hasPrimary ? "buddy" : "primary";
      const order = live.reduce((most, buddy) => Math.max(most, buddy.order + 1), 0);
      return [{ type: "buddy.created", buddy: { ...command.buddy, role }, order }];
    }
    case "buddy.chat.send":
    case "buddy.chat.reply": {
      const buddy = requireBuddy(projection, command.buddyId);
      if (buddy.archived) throw new DomainError("buddy_missing", `${buddy.name} was removed from the team.`);
      // A message lands once, however often it is sent.
      if ((projection.buddyMessages ?? []).some((message) => message.messageId === command.messageId)) return [];
      if (command.type === "buddy.chat.send" && command.from !== undefined) {
        const sender = requireBuddy(projection, command.from);
        if (sender.archived || sender.buddyId === buddy.buddyId)
          throw new DomainError("buddy_missing", "Only another buddy on the team can send this.");
        return [
          {
            type: "buddy.chat.sent",
            buddyId: buddy.buddyId,
            messageId: command.messageId,
            text: command.text,
            from: sender.buddyId,
            ...(command.helps ? { helps: command.helps } : {}),
          },
        ];
      }
      if (command.type === "buddy.chat.send")
        return [
          {
            type: "buddy.chat.sent",
            buddyId: buddy.buddyId,
            messageId: command.messageId,
            text: command.text,
            ...(command.team ? { team: command.team } : {}),
          },
        ];
      // A teammate named on a reply must be someone else on the team.
      for (const teammateId of [command.from, command.to]) {
        if (teammateId === undefined) continue;
        const teammate = requireBuddy(projection, teammateId);
        if (teammate.archived || teammate.buddyId === buddy.buddyId)
          throw new DomainError("buddy_missing", "Only another buddy on the team can be named here.");
      }
      return [
        {
          type: "buddy.chat.replied",
          buddyId: buddy.buddyId,
          messageId: command.messageId,
          text: command.text,
          ...(command.from ? { from: command.from } : {}),
          ...(command.to ? { to: command.to } : {}),
          ...(command.helps ? { helps: command.helps } : {}),
          ...(command.unanswered ? { unanswered: true } : {}),
          ...(command.progress ? { progress: true } : {}),
          ...(command.team ? { team: command.team } : {}),
          ...(command.asks ? { asks: command.asks } : {}),
          ...(command.signIn ? { signIn: command.signIn } : {}),
        },
      ];
    }
    case "buddies.team.send": {
      // Each buddy it reaches gets its own copy, answered in its own 1:1 chat and shown back in the team chat.
      const known = new Set((projection.buddyMessages ?? []).map((message) => message.messageId));
      const group = command.groupId ? requireGroup(projection, command.groupId) : undefined;
      if (group?.paused) throw new DomainError("group_paused", `${group.name} is paused. Resume it to send a message.`);
      const targets = group ? groupTargets(projection, group, command.text) : teamTargets(projection, command.text);
      if (targets.length === 0)
        throw new DomainError(
          "buddy_missing",
          group ? "This group has nobody in it. Add a buddy first." : "There is nobody on the team to read this.",
        );
      return targets
        .map((buddy) => ({ buddy, messageId: teamCopyId(command.messageId, buddy.buddyId) }))
        .filter(({ messageId }) => !known.has(messageId))
        .map(({ buddy, messageId }) => ({
          type: "buddy.chat.sent" as const,
          buddyId: buddy.buddyId,
          messageId,
          text: command.text,
          team: command.messageId,
          ...(group ? { group: group.groupId } : {}),
        }));
    }
    case "buddies.group.create": {
      const { group } = command;
      if ((projection.buddyGroups ?? []).some((entry) => entry.groupId === group.groupId)) return [];
      if ((projection.buddyGroups ?? []).length >= MAX_GROUPS)
        throw new DomainError("group_limit", `You can have at most ${MAX_GROUPS} groups.`);
      checkGroup(projection, group);
      return [{ type: "buddies.group.created", group: { ...group, buddyIds: [...new Set(group.buddyIds)] } }];
    }
    case "buddies.group.update": {
      const group = requireGroup(projection, command.groupId);
      const { projectId, buddyIds, leadId: askedLead } = command.changes;
      const members = buddyIds ?? group.buddyIds;
      // A lead who leaves the group hands it to the next member.
      const leadId = askedLead ?? (members.includes(group.leadId) ? group.leadId : (members[0] ?? group.leadId));
      const place = projectId === null ? undefined : (projectId ?? group.projectId);
      checkGroup(projection, { buddyIds: members, leadId, ...(place ? { projectId: place } : {}) });
      const changes = {
        ...command.changes,
        ...(command.changes.buddyIds ? { buddyIds: [...new Set(command.changes.buddyIds)] } : {}),
        ...(leadId !== group.leadId ? { leadId } : {}),
      };
      return [{ type: "buddies.group.updated", groupId: group.groupId, changes }];
    }
    case "buddies.group.remove":
      if (!(projection.buddyGroups ?? []).some((entry) => entry.groupId === command.groupId)) return [];
      return [{ type: "buddies.group.removed", groupId: command.groupId }];
    case "buddy.chat.thread": {
      const buddy = requireBuddy(projection, command.buddyId);
      if (buddy.chatThreadId === command.threadId) return [];
      return [{ type: "buddy.chat.thread.set", buddyId: buddy.buddyId, threadId: command.threadId }];
    }
    case "buddy.update": {
      requireBuddy(projection, command.buddyId);
      const { name } = command.changes;
      if (name !== undefined) {
        const other = buddyNamed(projection, name);
        if (other && other.buddyId !== command.buddyId)
          throw new DomainError("buddy_name_taken", `Another buddy is already called ${name}.`);
      }
      return [{ type: "buddy.updated", buddyId: command.buddyId, changes: command.changes }];
    }
    case "buddy.archive": {
      const buddy = requireBuddy(projection, command.buddyId);
      const events: DomainDecision[] = [];
      for (const task of projection.tasks ?? [])
        if (task.buddyId === buddy.buddyId && task.status === "queued")
          events.push({ type: "task.cancelled", taskId: task.taskId });
      events.push({ type: "buddy.archived", buddyId: buddy.buddyId });
      if (buddy.role === "primary") {
        const next = (projection.buddies ?? [])
          .filter((other) => !other.archived && other.buddyId !== buddy.buddyId)
          .sort((left, right) => left.order - right.order)[0];
        if (next) events.push({ type: "buddy.primary.changed", buddyId: next.buddyId });
      }
      return events;
    }
    case "buddy.setPrimary": {
      const buddy = requireBuddy(projection, command.buddyId);
      if (buddy.archived) throw new DomainError("buddy_missing", `${buddy.name} was removed from the team.`);
      if (buddy.role === "primary") return [];
      return [{ type: "buddy.primary.changed", buddyId: buddy.buddyId }];
    }
    case "buddy.reorder": {
      const ids = new Set((projection.buddies ?? []).filter((buddy) => !buddy.archived).map((buddy) => buddy.buddyId));
      if (command.buddyIds.length !== ids.size || command.buddyIds.some((id) => !ids.has(id)))
        throw new DomainError("buddy_missing", "Reorder needs every buddy once.");
      return [{ type: "buddy.reordered", buddyIds: command.buddyIds }];
    }
    case "buddy.handoff.set": {
      requireBuddy(projection, command.buddyId);
      requireBuddy(projection, command.rule.to);
      if (command.rule.to === command.buddyId)
        throw new DomainError("handoff_invalid", "A buddy cannot hand its work to itself.");
      return [{ type: "buddy.handoff.set", buddyId: command.buddyId, rule: command.rule }];
    }
    case "buddy.handoff.remove":
      requireBuddy(projection, command.buddyId);
      return [{ type: "buddy.handoff.removed", buddyId: command.buddyId, ruleId: command.ruleId }];
    case "buddy.memory.propose": {
      const buddy = requireBuddy(projection, command.buddyId);
      const clean = safeNote(command.note.text);
      const text = clean.toLowerCase();
      // A note it already has, or already proposed, is not proposed again.
      if ([...buddy.memory, ...buddy.pendingMemory].some((note) => note.text.trim().toLowerCase() === text)) return [];
      return [{ type: "buddy.memory.proposed", buddyId: command.buddyId, note: { ...command.note, text: clean } }];
    }
    case "buddy.memory.accept": {
      const buddy = requireBuddy(projection, command.buddyId);
      if (!buddy.pendingMemory.some((note) => note.noteId === command.noteId)) return [];
      return [
        {
          type: "buddy.memory.accepted",
          buddyId: command.buddyId,
          noteId: command.noteId,
          ...(command.text ? { text: safeNote(command.text) } : {}),
        },
      ];
    }
    case "buddy.memory.add": {
      const buddy = requireBuddy(projection, command.buddyId);
      const clean = safeNote(command.note.text);
      if (buddy.memory.some((note) => note.text.trim().toLowerCase() === clean.toLowerCase())) return [];
      return [{ type: "buddy.memory.added", buddyId: command.buddyId, note: { ...command.note, text: clean } }];
    }
    case "buddy.playbook.save": {
      requireBuddy(projection, command.buddyId);
      if (!projection.projects.some((project) => project.projectId === command.playbook.projectId))
        throw new DomainError("project_missing", "That project is not in ZLI.");
      const { taskId, ...rest } = command.playbook;
      return [
        {
          type: "buddy.playbook.saved",
          buddyId: command.buddyId,
          playbook: {
            ...rest,
            title: safeNote(command.playbook.title),
            steps: command.playbook.steps.map((step) => safeNote(step)),
            ...(taskId ? { taskId } : {}),
          },
        },
      ];
    }
    case "buddy.playbook.remove": {
      const buddy = requireBuddy(projection, command.buddyId);
      if (!(buddy.playbooks ?? []).some((entry) => entry.playbookId === command.playbookId)) return [];
      return [{ type: "buddy.playbook.removed", buddyId: command.buddyId, playbookId: command.playbookId }];
    }
    case "buddy.memory.remove":
      requireBuddy(projection, command.buddyId);
      return [{ type: "buddy.memory.removed", buddyId: command.buddyId, noteId: command.noteId }];
    case "buddies.pause":
      return projection.buddySettings?.paused ? [] : [{ type: "buddies.paused" }];
    case "buddies.resume":
      return projection.buddySettings?.paused ? [{ type: "buddies.resumed" }] : [];
    case "buddies.jobs.set": {
      const { type: _, ...change } = command;
      return [{ type: "buddies.jobs.changed", ...change }];
    }
    case "buddies.quality":
      return [{ type: "buddies.quality.changed", quality: command.quality }];
    case "buddies.watch.set":
      return (projection.buddySettings?.watch?.on ?? false) === command.on
        ? []
        : [{ type: "buddies.watch.changed", on: command.on }];
    case "buddies.watch.offered":
      return projection.buddySettings?.watch?.offered ? [] : [{ type: "buddies.watch.offer.made" }];
    case "buddies.watch.mute": {
      const thread = projection.threads.find((entry) => [entry.threadId, mutedAs(entry)].includes(command.threadId));
      if (command.muted && !thread) throw new DomainError("thread_missing", "That chat no longer exists.");
      const threadId = thread ? mutedAs(thread) : command.threadId;
      const muted = projection.buddySettings?.watch?.muted.includes(threadId) ?? false;
      if (muted === command.muted) return [];
      const given = command.muted && (projection.managed ?? []).some(({ chat }) => chat === threadId);
      return [
        ...(given ? [{ type: "buddies.manage.removed" as const, chat: threadId }] : []),
        { type: "buddies.watch.muted", threadId, muted: command.muted },
      ];
    }
    case "buddies.follow.set": {
      const { follow } = command;
      requireChat(projection, follow.watch);
      if (follow.to !== undefined) {
        requireChat(projection, follow.to);
        if (follow.to === follow.watch) throw new DomainError("follow_target", "A chat cannot follow up on itself.");
      }
      const others = (projection.follows ?? []).filter((entry) => entry.followId !== follow.followId);
      if (others.length >= WATCH.follows)
        throw new DomainError("follow_limit", `You have ${WATCH.follows} follow-ups already. Remove one first.`);
      return [{ type: "buddies.follow.added", follow }];
    }
    case "buddies.follow.remove":
      return (projection.follows ?? []).some((follow) => follow.followId === command.followId)
        ? [{ type: "buddies.follow.removed", followId: command.followId }]
        : [];
    case "buddies.manage.set": {
      const thread = projection.threads.find((entry) => [entry.threadId, mutedAs(entry)].includes(command.threadId));
      if (!thread) throw new DomainError("thread_missing", "That chat no longer exists.");
      const primary = (projection.buddies ?? []).find((buddy) => buddy.role === "primary" && !buddy.archived);
      if (!primary) throw new DomainError("buddy_missing", "You have no Primary buddy to give it to.");
      if (!ownChat(thread) || buddyWorkRule(projection)(thread))
        throw new DomainError("manage_chat", "Another agent or buddy already looks after this chat.");
      const chat = mutedAs(thread);
      if ((projection.managed ?? []).filter((entry) => entry.chat !== chat).length >= MANAGE.chats)
        throw new DomainError(
          "manage_limit",
          `${primary.name} has ${MANAGE.chats} chats already. Take one back first.`,
        );
      const muted = projection.buddySettings?.watch?.muted.includes(chat);
      return [
        ...(muted ? [{ type: "buddies.watch.muted" as const, threadId: chat, muted: false }] : []),
        { type: "buddies.manage.added", managed: { chat, ...(command.goal ? { goal: command.goal } : {}) } },
      ];
    }
    case "buddies.manage.remove": {
      const thread = projection.threads.find((entry) => entry.threadId === command.threadId);
      const chat = thread ? mutedAs(thread) : command.threadId;
      return (projection.managed ?? []).some((entry) => entry.chat === chat)
        ? [{ type: "buddies.manage.removed", chat }]
        : [];
    }
    case "buddies.manage.stop":
      throw new DomainError("unsupported_command", "This is decided with the chats it stops.");
    case "buddies.manage.step": {
      const { type: _type, ...step } = command;
      return (projection.managed ?? []).some((entry) => entry.chat === command.chat)
        ? [{ type: "buddies.manage.stepped", ...step }]
        : [];
    }
    case "buddy.report.post": {
      requireBuddy(projection, command.buddyId);
      if ((projection.buddyMessages ?? []).some((message) => message.messageId === command.messageId)) return [];
      return [{ ...command, type: "buddy.report.posted" }];
    }
    case "buddy.report.settle": {
      const report = projection.buddyMessages?.find((message) => message.messageId === command.messageId)?.report;
      const item = report?.items.find((entry) => entry.itemId === command.itemId);
      return item && !item.settled ? [{ ...command, type: "buddy.report.settled" }] : [];
    }
    case "buddy.report.pass":
      throw new DomainError("unsupported_command", "This is decided with the chat it goes to.");
    case "buddies.about.add": {
      // Every buddy reads these, so they get the same check as a buddy's own notes.
      const clean = safeNote(command.note.text);
      const known = projection.buddySettings?.aboutMe ?? [];
      const same = (text: string) => text.trim().toLowerCase();
      // A fact already known, in the same words, is not kept twice.
      if (known.some((note) => note.noteId === command.note.noteId || same(note.text) === same(clean))) return [];
      if (command.note.by !== undefined) requireBuddy(projection, command.note.by);
      return [{ type: "buddies.about.added", note: { ...command.note, text: clean } }];
    }
    case "buddies.about.remove":
      if (!(projection.buddySettings?.aboutMe ?? []).some((note) => note.noteId === command.noteId)) return [];
      return [{ type: "buddies.about.removed", noteId: command.noteId }];
    case "task.assign": {
      const buddy = requireBuddy(projection, command.task.buddyId);
      if (buddy.archived) throw new DomainError("buddy_missing", `${buddy.name} was removed from the team.`);
      if (findTask(projection, command.task.taskId)) return [];
      if (!projection.projects.some((project) => project.projectId === command.task.projectId))
        throw new DomainError("project_missing", "That project is not in ZLI.");
      const parent = command.task.parentTaskId ? findTask(projection, command.task.parentTaskId) : undefined;
      if (command.task.parentTaskId && !parent)
        throw new DomainError("task_missing", "The job this hands on from is gone.");
      const handoffDepth = parent ? parent.handoffDepth + 1 : 0;
      const policy = teamDefaults(projection.buddySettings);
      if (policy.mode === "solo" && (command.task.origin.kind === "agent" || command.task.origin.threadId))
        throw new DomainError("handoff_limit", "Switch from Solo to Auto in Settings > Agents to delegate.");
      if (command.task.kind !== "review" && policy.maxDepth !== undefined && handoffDepth > policy.maxDepth)
        throw new DomainError("handoff_limit", "This job reached the delegation depth limit.");
      if (handoffDepth > MAX_HANDOFF_DEPTH)
        throw new DomainError(
          "handoff_limit",
          `Jobs can be handed on ${MAX_HANDOFF_DEPTH} times. Ask the person before handing this on again.`,
        );
      if (parent && parent.buddyId === buddy.buddyId && command.task.origin.kind === "agent")
        throw new DomainError("handoff_invalid", "Hand this to another buddy, not yourself.");
      const open = (projection.tasks ?? []).filter((task) => task.buddyId === buddy.buddyId && isBusyTask(task)).length;
      if (open >= MAX_OPEN_JOBS)
        throw new DomainError(
          "job_limit",
          `${buddy.name} already has ${open} jobs open. Finish or drop some before giving it more.`,
        );
      return [{ type: "task.assigned", task: { ...command.task, kind: command.task.kind ?? "job" }, handoffDepth }];
    }
    case "task.prepare": {
      const task = requireTask(projection, command.taskId);
      if (task.status !== "queued") return [];
      return [{ type: "task.preparing", taskId: task.taskId }];
    }
    case "task.start": {
      const task = requireTask(projection, command.taskId);
      if (task.status !== "queued" && task.status !== "preparing") return [];
      const { type: _type, ...fields } = command;
      return [{ type: "task.started", ...fields }];
    }
    case "task.status": {
      const task = requireTask(projection, command.taskId);
      if (task.status === command.status && task.needs?.kind === command.needs?.kind && !command.nudged) return [];
      if (task.status !== command.status && !ALLOWED[task.status].includes(command.status)) return [];
      return [
        {
          type: "task.status.changed",
          taskId: task.taskId,
          status: command.status,
          ...(command.needs ? { needs: command.needs } : {}),
          ...(command.nudged ? { nudged: true as const } : {}),
          ...(command.fresh ? { fresh: true as const } : {}),
        },
      ];
    }
    case "task.question.ask": {
      const task = requireOpenTask(projection, command.taskId);
      return [
        {
          type: "task.question.asked",
          taskId: task.taskId,
          question: {
            questionId: command.questionId,
            text: command.text,
            ...(command.options?.length ? { options: command.options } : {}),
          },
        },
      ];
    }
    case "task.question.answer": {
      const task = requireTask(projection, command.taskId);
      const question = task.questions.find((candidate) => candidate.questionId === command.questionId);
      if (!question) throw new DomainError("task_missing", "That question is gone.");
      if (question.answer !== undefined) return [];
      return [
        {
          type: "task.question.answered",
          taskId: task.taskId,
          questionId: question.questionId,
          answer: command.answer,
        },
      ];
    }
    case "task.finish": {
      const task = requireOpenTask(projection, command.taskId);
      return [
        {
          type: "task.finished",
          ...(command.checks ? { checks: command.checks } : {}),
          ...(command.remaining ? { remaining: command.remaining } : {}),
          taskId: task.taskId,
          summary: command.summary,
          screenshots: command.screenshots ?? [],
        },
      ];
    }
    case "task.result": {
      const task = requireTask(projection, command.taskId);
      if (!isOpenTask(task)) return [];
      return [{ type: "task.result.recorded", taskId: task.taskId, result: command.result }];
    }
    case "task.review.attach":
      requireTask(projection, command.taskId);
      return [{ type: "task.review.attached", taskId: command.taskId, review: command.review }];
    case "task.revise": {
      const task = requireTask(projection, command.taskId);
      if (!task.threadId || !["ready", "working", "needs_you", "failed", "stopped"].includes(task.status))
        throw new DomainError("task_closed", "This job can no longer be changed. Give a new job instead.");
      return [{ type: "task.revised", taskId: task.taskId, note: command.note }];
    }
    case "task.continue": {
      const task = requireTask(projection, command.taskId);
      if (task.status !== "working") return [];
      return [
        {
          type: "task.continued",
          taskId: task.taskId,
          note: command.note,
        },
      ];
    }
    case "task.wait": {
      const task = requireTask(projection, command.taskId);
      if (task.status !== "working" || task.waitsUntil === command.until) return [];
      return [{ type: "task.waiting", taskId: task.taskId, ...(command.until ? { until: command.until } : {}) }];
    }
    case "task.ship": {
      const task = requireTask(projection, command.taskId);
      if (task.status !== "ready") throw new DomainError("task_closed", "Only a finished job can be shipped.");
      return [{ type: "task.shipped", taskId: task.taskId, ...(command.prUrl ? { prUrl: command.prUrl } : {}) }];
    }
    case "task.cancel": {
      const task = requireTask(projection, command.taskId);
      if (!isOpenTask(task)) return [];
      return [{ type: "task.cancelled", taskId: task.taskId }];
    }
    case "task.close": {
      const task = requireTask(projection, command.taskId);
      if (task.status === "closed" || task.status === "cancelled") return [];
      return [{ type: "task.closed", taskId: task.taskId, ...(command.undo ? { undone: true } : {}) }];
    }
    case "task.retry": {
      const task = requireTask(projection, command.taskId);
      if (!["failed", "stopped", "cancelled"].includes(task.status))
        throw new DomainError("task_closed", "Only a stopped or failed job can start again.");
      return [{ type: "task.retried", taskId: task.taskId }];
    }
    case "task.engine": {
      const task = requireOpenTask(projection, command.taskId);
      return [{ type: "task.engine.changed", taskId: task.taskId, pick: command.pick, threadId: command.threadId }];
    }
    case "routine.create": {
      requireBuddy(projection, command.routine.buddyId);
      if ((projection.routines ?? []).some((routine) => routine.routineId === command.routine.routineId)) return [];
      return [{ type: "routine.created", routine: command.routine }];
    }
    case "routine.update":
      requireRoutine(projection, command.routineId);
      if (command.changes.buddyId) requireBuddy(projection, command.changes.buddyId);
      return [{ type: "routine.updated", routineId: command.routineId, changes: command.changes }];
    case "routine.remove":
      if (!(projection.routines ?? []).some((routine) => routine.routineId === command.routineId)) return [];
      return [{ type: "routine.removed", routineId: command.routineId }];
    case "routine.setPaused": {
      const routine = requireRoutine(projection, command.routineId);
      if (routine.paused === command.paused) return [];
      return [{ type: "routine.paused.changed", routineId: routine.routineId, paused: command.paused }];
    }
    case "routine.fire": {
      const routine = requireRoutine(projection, command.routineId);
      // The same slot or GitHub event fires once, however often it is seen.
      if (routine.seen.includes(command.key) || routine.paused || projection.buddySettings?.paused) return [];
      const buddy = findBuddy(projection, routine.buddyId);
      if (!buddy || buddy.archived) return [];
      return [
        { type: "routine.fired", routineId: routine.routineId, key: command.key, taskId: command.taskId },
        {
          type: "task.assigned",
          task: {
            taskId: command.taskId,
            buddyId: routine.buddyId,
            projectId: routine.projectId,
            kind: "job",
            goal: command.goal ?? routine.goal,
            origin: { kind: "routine", routineId: routine.routineId },
          },
          handoffDepth: 0,
        },
      ];
    }
    case "task.takeover": {
      const task = requireTask(projection, command.taskId);
      if (task.needs?.kind === "takeover") return [];
      if (task.status !== "working" || !task.threadId)
        throw new DomainError("task_closed", "Only a job that is working can be taken over.");
      return [{ type: "task.takeover.started", taskId: task.taskId }];
    }
    case "task.handback": {
      const task = requireTask(projection, command.taskId);
      if (task.needs?.kind !== "takeover") return [];
      return [{ type: "task.takeover.ended", taskId: task.taskId, ...(command.note ? { note: command.note } : {}) }];
    }
    case "buddy.home": {
      const buddy = requireBuddy(projection, command.buddyId);
      if (buddy.home?.worktreeId === command.worktreeId && buddy.home.path === command.path) return [];
      if (!projection.worktrees.some((worktree) => worktree.worktreeId === command.worktreeId))
        throw new DomainError("worktree_missing", "That home folder is not in the workspace.");
      return [{ type: "buddy.home.set", buddyId: buddy.buddyId, worktreeId: command.worktreeId, path: command.path }];
    }
    case "goal.create": {
      if (command.goal.team && teamDefaults(projection.buddySettings).mode === "solo")
        throw new DomainError("handoff_limit", "Switch from Solo to Auto in Settings > Agents to start a team.");
      if (command.goal.sourceThreadId) {
        const source = projection.threads.find((entry) => entry.threadId === command.goal.sourceThreadId);
        const workspace = projection.worktrees.find((entry) => entry.worktreeId === source?.worktreeId);
        if (!workspace || workspace.projectId !== command.goal.projectId || !command.goal.team)
          throw new DomainError("project_missing", "Start the team from a chat in this project.");
      }
      const lead = requireBuddy(projection, command.goal.buddyId);
      if (lead.archived) throw new DomainError("buddy_missing", `${lead.name} was removed from the team.`);
      if (findGoal(projection, command.goal.goalId)) return [];
      // The same goal sent twice (a double click, a resent message, a chat that asks again) runs once.
      const repeat = command.goal.team ? sameLiveTeam(projection, command.goal) : undefined;
      if (repeat)
        throw new DomainError(
          "goal_exists",
          `A team is already working on “${firstSentence(repeat.text, 80)}”. Open it from Teams, or stop it first.`,
        );
      const startedIn = command.goal.groupId ? requireGroup(projection, command.goal.groupId) : undefined;
      const projectId =
        command.goal.projectId ?? projection.projects.find((project) => isBuddyHome(project))?.projectId;
      if (!projectId || !projection.projects.some((project) => project.projectId === projectId))
        throw new DomainError("project_missing", "That project is not in ZLI.");
      const live = (projection.goals ?? []).filter((goal) => goal.status === "working" || goal.status === "needs_you");
      if (live.length >= MAX_LIVE_GOALS)
        throw new DomainError(
          "goal_limit",
          `The team already has ${live.length} goals going. Finish or stop one before adding another.`,
        );
      const { team, ...made } = command.goal;
      if (!team) return [{ type: "goal.created", goal: { ...made, projectId } }];
      for (const buddyId of team.buddyIds ?? []) {
        const member = requireBuddy(projection, buddyId);
        if (member.archived) throw new DomainError("buddy_missing", `${member.name} was removed from the team.`);
      }
      const defaults = teamDefaults(projection.buddySettings);
      return [
        {
          type: "goal.created",
          goal: {
            ...made,
            projectId,
            team: {
              autoStart: team.autoStart ?? defaults.autoStart,
              // A group sets its own review rounds for the work started in it.
              reviewRounds: startedIn?.reviewRounds ?? defaults.reviewRounds,
              buddyIds: [...new Set(team.buddyIds ?? [])],
            },
          },
        },
      ];
    }
    case "goal.plan.submit": {
      const goal = requireTeam(projection, command.goalId);
      if (goal.status === "done" || goal.status === "stopped")
        throw new DomainError("goal_closed", "This team has ended.");
      if (goal.team.phase !== "planning" && goal.team.phase !== "plan_ready")
        throw new DomainError("plan_started", "The plan already went. Add tasks from the team page instead.");
      const plan = command.plan.map((item) => withBuddy(projection, goal, item));
      const submitted: DomainDecision = {
        type: "goal.plan.submitted",
        goalId: goal.goalId,
        plan,
        ...(command.notes ? { notes: command.notes } : {}),
      };
      if (goal.team.autoStart) return [submitted, ...approvePlan(projection, goal, plan)];
      return [submitted, { type: "goal.needed", goalId: goal.goalId, text: "Check the plan and press Go" }];
    }
    case "goal.plan.approve": {
      const goal = requireTeam(projection, command.goalId);
      if (goal.team.phase !== "plan_ready") throw new DomainError("plan_started", "There is no plan waiting for Go.");
      // A stopped or finished team keeps its plan to read, but Go no longer starts its jobs.
      if (goal.status === "done" || goal.status === "stopped")
        throw new DomainError("goal_closed", "This team was stopped. Start a new goal to run the plan.");
      return approvePlan(
        projection,
        goal,
        command.plan.map((item) => withBuddy(projection, goal, item)),
      );
    }
    case "goal.task.add": {
      const goal = requireTeam(projection, command.goalId);
      if (goal.team.phase !== "working")
        throw new DomainError("plan_started", "Tasks can be added while the team is working.");
      // A stopped team keeps its phase, but starts no more work.
      if (goal.status === "done" || goal.status === "stopped")
        throw new DomainError("goal_closed", "This team was stopped. Start a new goal to add work.");
      if (goal.team.plan.length >= MAX_TEAM_TASKS)
        throw new DomainError("plan_full", `A team plan holds up to ${MAX_TEAM_TASKS} tasks.`);
      if (goal.team.plan.some((item) => item.planTaskId === command.task.planTaskId)) return [];
      const item = withBuddy(projection, goal, command.task);
      if (
        item.dependsOn?.some((id) => !goal.team.plan.some((entry) => entry.planTaskId === id)) ||
        new Set(item.dependsOn).size !== (item.dependsOn?.length ?? 0)
      )
        throw new DomainError("plan_started", "Choose distinct prerequisites from this team.");
      const task = { ...item, taskId: item.planTaskId };
      return [
        { type: "goal.task.added", goalId: goal.goalId, task },
        teamJob(projection, goal, task, goal.team.baseRef),
      ];
    }
    case "goal.task.accept": {
      const goal = requireTeam(projection, command.goalId);
      const item = goal.team.plan.find((entry) => entry.taskId === command.taskId);
      if (!item) throw new DomainError("task_missing", "That task is not in the plan.");
      if (item.accepted) return [];
      // Use as is ends the wait for review notes too, so the team can sum up instead of waiting on this job.
      const job = findTask(projection, command.taskId);
      return [
        { type: "goal.task.accepted", goalId: goal.goalId, taskId: command.taskId },
        ...(job?.status === "needs_you"
          ? [{ type: "task.status.changed" as const, taskId: job.taskId, status: "ready" as const }]
          : []),
      ];
    }
    case "goal.task.drop": {
      const goal = requireTeam(projection, command.goalId);
      if (goal.team.phase !== "planning" && goal.team.phase !== "plan_ready" && goal.team.phase !== "working")
        throw new DomainError("plan_started", "The team is already combining its work.");
      const item = goal.team.plan.find(
        (entry) => entry.taskId === command.taskId || entry.planTaskId === command.taskId,
      );
      if (!item) return [];
      const dependents = dependentsOf(goal.team.plan, item.planTaskId);
      if (dependents.length > 0 && !command.cascade)
        throw new DomainError(
          "plan_started",
          `${dependents.map((entry) => `“${firstSentence(entry.title, 60)}”`).join(", ")} ${dependents.length === 1 ? "waits" : "wait"} on this task. Drop ${dependents.length === 1 ? "it" : "them"} too, or keep this task.`,
        );
      // Dependents go first, so the plan never holds a task waiting on one that is gone.
      const events: DomainDecision[] = [];
      for (const entry of [...dependents].reverse().concat(item)) {
        const task = entry.taskId ? findTask(projection, entry.taskId) : undefined;
        if (task && isOpenTask(task)) events.push({ type: "task.cancelled", taskId: task.taskId });
        events.push({
          type: "goal.task.dropped",
          goalId: goal.goalId,
          taskId: entry === item ? command.taskId : (entry.taskId ?? entry.planTaskId),
        });
      }
      return events;
    }
    case "goal.task.budget": {
      const goal = requireTeam(projection, command.goalId);
      if (goal.status === "done" || goal.status === "stopped")
        throw new DomainError("goal_closed", "This team has ended.");
      const item = goal.team.plan.find(
        (entry) => entry.taskId === command.taskId || entry.planTaskId === command.taskId,
      );
      if (!item) throw new DomainError("task_missing", "That task is not in the plan.");
      if ((item.budgetUsd ?? 0) === command.budgetUsd) return [];
      const events: DomainDecision[] = [
        { type: "goal.task.budget.set", goalId: goal.goalId, taskId: item.planTaskId, budgetUsd: command.budgetUsd },
      ];
      // A job stopped at its limit goes on once the limit is above what it spent, or gone.
      const job = item.taskId ? findTask(projection, item.taskId) : undefined;
      if (job?.status === "needs_you" && job.needs?.kind === "budget") {
        const spent = taskSpend(projection, job).usd;
        if (command.budgetUsd > 0 && command.budgetUsd <= spent)
          throw new DomainError(
            "budget_low",
            `It already spent $${spent.toFixed(2)}. Set a limit above that to let it go on.`,
          );
        events.push({ type: "task.status.changed", taskId: job.taskId, status: "working" });
      }
      return events;
    }
    case "goal.combine": {
      const goal = requireTeam(projection, command.goalId);
      if (goal.team.phase !== "working") return [];
      return [{ type: "goal.combining", goalId: goal.goalId, branch: command.branch, worktreeId: command.worktreeId }];
    }
    case "goal.merge": {
      const goal = requireTeam(projection, command.goalId);
      if (goal.team.phase !== "combining" || goal.team.combine?.merged.includes(command.taskId)) return [];
      return [{ type: "goal.merged", goalId: goal.goalId, taskId: command.taskId }];
    }
    case "goal.conflict": {
      const goal = requireTeam(projection, command.goalId);
      const combine = goal.team.combine;
      if (goal.team.phase !== "combining" || !combine) return [];
      if (combine.conflict?.resolveTaskId === command.resolveTaskId || findTask(projection, command.resolveTaskId))
        return [];
      const task = requireTask(projection, command.taskId);
      const buddy = requireBuddy(projection, command.buddyId);
      const files = command.files.length > 0 ? command.files.slice(0, 20).join(", ") : "the files git names";
      const brief = `Merge the branch ${task.branch ?? "of the task"} into this branch (the team branch ${combine.branch}) and fix the conflicts in ${files}. Keep both sides working, run the tests, and commit the merge. The task was: ${firstSentence(task.goal, 200)}`;
      return [
        {
          type: "goal.conflicted",
          goalId: goal.goalId,
          taskId: command.taskId,
          files: command.files,
          resolveTaskId: command.resolveTaskId,
        },
        {
          type: "task.assigned",
          task: {
            taskId: command.resolveTaskId,
            buddyId: buddy.buddyId,
            projectId: goal.projectId,
            kind: "job",
            goal: brief.slice(0, MAX_GOAL),
            origin: { kind: "primary", goalId: goal.goalId },
            baseRef: combine.branch,
            quiet: true,
          },
          handoffDepth: 0,
        },
      ];
    }
    case "goal.combine.done": {
      const goal = requireTeam(projection, command.goalId);
      if (goal.team.phase !== "combining") return [];
      return [{ type: "goal.combined", goalId: goal.goalId, diff: command.diff }];
    }
    case "goal.pr": {
      const goal = requireTeam(projection, command.goalId);
      if (goal.team.prUrl === command.prUrl) return [];
      return [{ type: "goal.pr.set", goalId: goal.goalId, prUrl: command.prUrl }];
    }
    case "buddies.team":
      return [{ type: "buddies.team.changed", team: command.team }];
    case "goal.stop": {
      const goal = requireGoal(projection, command.goalId);
      if (goal.status === "done" || goal.status === "stopped") return [];
      // Stopping a goal drops its jobs that have not started, and stops the ones running.
      const events: DomainDecision[] = [];
      for (const task of projection.tasks ?? [])
        if (task.origin.goalId === goal.goalId && isOpenTask(task) && task.status !== "ready")
          events.push({ type: "task.cancelled", taskId: task.taskId });
      events.push({ type: "goal.stopped", goalId: goal.goalId });
      return events;
    }
    case "goal.resume": {
      const goal = requireGoal(projection, command.goalId);
      if (goal.status === "working") return [];
      return [{ type: "goal.resumed", goalId: goal.goalId }];
    }
    case "goal.round": {
      const goal = requireGoal(projection, command.goalId);
      if (goal.status !== "working" || findTask(projection, command.taskId)) return [];
      const lead = findBuddy(projection, goal.buddyId);
      if (!lead || lead.archived) return [{ type: "goal.needed", goalId: goal.goalId, text: "Its lead left the team" }];
      return [
        { type: "goal.round.started", goalId: goal.goalId },
        {
          type: "task.assigned",
          task: {
            taskId: command.taskId,
            buddyId: lead.buddyId,
            projectId: goal.projectId,
            kind: "job",
            goal: goal.text,
            origin: { kind: "goal", goalId: goal.goalId },
            // A planning turn is the lead's own business: its result never lands in Needs you.
            quiet: true,
          },
          handoffDepth: 0,
        },
      ];
    }
    case "goal.finish": {
      const goal = requireGoal(projection, command.goalId);
      if (goal.status === "done" || goal.status === "stopped") return [];
      return [{ type: "goal.finished", goalId: goal.goalId, summary: command.summary }];
    }
    case "goal.needs": {
      const goal = requireGoal(projection, command.goalId);
      if (goal.status !== "working") return [];
      return [{ type: "goal.needed", goalId: goal.goalId, text: command.text }];
    }
  }
}

/** Goals running at once, so a misled chat cannot start a pile of them. */
const MAX_LIVE_GOALS = 6;

/** A live team in the same project with the same goal, written the same way give or take case and spacing. */
function sameLiveTeam(
  projection: RuntimeProjection,
  goal: { text: string; projectId?: string | undefined },
): GoalProjection | undefined {
  const flat = (text: string) => text.replace(/\s+/gu, " ").trim().toLowerCase();
  const text = flat(goal.text);
  return (projection.goals ?? []).find(
    (entry) =>
      isTeam(entry) &&
      (entry.status === "working" || entry.status === "needs_you") &&
      (goal.projectId === undefined || entry.projectId === goal.projectId) &&
      flat(entry.text) === text,
  );
}

function findGoal(projection: RuntimeProjection, goalId: string) {
  return (projection.goals ?? []).find((goal) => goal.goalId === goalId);
}

function requireGoal(projection: RuntimeProjection, goalId: string) {
  const goal = findGoal(projection, goalId);
  if (!goal) throw new DomainError("goal_missing", `No goal with id ${goalId}.`);
  return goal;
}

function requireTeam(projection: RuntimeProjection, goalId: string): GoalProjection & { team: TeamState } {
  const goal = requireGoal(projection, goalId);
  if (!isTeam(goal)) throw new DomainError("goal_missing", "That goal is not a team.");
  return goal;
}

/** A plan task with its buddy: the one named, else someone on the team other than its lead, else the lead. */
function withBuddy(
  projection: RuntimeProjection,
  goal: GoalProjection & { team: TeamState },
  item: Omit<TeamPlanTask, "taskId" | "accepted">,
): TeamPlanTask {
  if (item.buddyId) {
    const buddy = requireBuddy(projection, item.buddyId);
    if (buddy.archived) throw new DomainError("buddy_missing", `${buddy.name} was removed from the team.`);
    return item;
  }
  const live = (projection.buddies ?? []).filter((buddy) => !buddy.archived);
  const picked = live.filter((buddy) => goal.team.buddyIds.includes(buddy.buddyId));
  const doer =
    picked.find((buddy) => buddy.buddyId !== goal.buddyId) ??
    live.find((buddy) => buddy.buddyId !== goal.buddyId && buddy.role !== "primary") ??
    findBuddy(projection, goal.buddyId);
  return doer ? { ...item, buddyId: doer.buddyId } : item;
}

/** Go: every task gets its job, all from the branch the project is on now. */
function approvePlan(
  projection: RuntimeProjection,
  goal: GoalProjection & { team: TeamState },
  plan: readonly TeamPlanTask[],
): DomainDecision[] {
  const checkout = projection.worktrees.find(
    (worktree) => worktree.projectId === goal.projectId && worktree.kind === "checkout",
  );
  const source = projection.threads.find((entry) => entry.threadId === goal.sourceThreadId);
  const baseRef =
    projection.worktrees.find((entry) => entry.worktreeId === source?.worktreeId)?.branch ||
    checkout?.branch ||
    undefined;
  const seen = new Set<string>();
  for (const item of plan) {
    if (
      seen.has(item.planTaskId) ||
      item.dependsOn?.some((id) => !seen.has(id)) ||
      new Set(item.dependsOn).size !== (item.dependsOn?.length ?? 0)
    )
      throw new DomainError(
        "plan_started",
        "Each task can depend only on distinct earlier tasks. Check the plan and try again.",
      );
    seen.add(item.planTaskId);
  }
  const items = plan.map((item) => ({ ...item, taskId: item.taskId ?? item.planTaskId }));
  for (const item of items)
    if (findTask(projection, item.taskId))
      throw new DomainError("task_exists", "A task in this plan already has a job. Edit the plan and try again.");
  return [
    { type: "goal.plan.approved", goalId: goal.goalId, plan: items, ...(baseRef ? { baseRef } : {}) },
    ...items.map((item) => teamJob(projection, goal, item, baseRef)),
  ];
}

/** The buddy job for one plan task. */
function teamJob(
  projection: RuntimeProjection,
  goal: GoalProjection & { team: TeamState },
  item: TeamPlanTask & { taskId: string },
  baseRef: string | undefined,
): DomainDecision {
  const buddyId = item.buddyId ?? goal.buddyId;
  const buddy = requireBuddy(projection, buddyId);
  if (buddy.archived) throw new DomainError("buddy_missing", `${buddy.name} was removed from the team.`);
  const text = [item.title, item.notes, `This is one task of a team goal: ${firstSentence(goal.text, 300)}`]
    .filter(Boolean)
    .join("\n\n");
  return {
    type: "task.assigned",
    task: {
      taskId: item.taskId,
      buddyId,
      projectId: goal.projectId,
      kind: "job",
      goal: text.slice(0, MAX_GOAL),
      origin: { kind: "primary", goalId: goal.goalId },
      ...(baseRef ? { baseRef } : {}),
      // The team page follows its tasks; a finished one is not the person's to ship.
      quiet: true,
    },
    handoffDepth: 0,
  };
}

function requireGroup(projection: RuntimeProjection, groupId: string): BuddyGroup {
  const group = (projection.buddyGroups ?? []).find((entry) => entry.groupId === groupId);
  if (!group) throw new DomainError("group_missing", "That group was deleted.");
  return group;
}

/** A group's members are buddies still on the team, it is led by one of them, and its project is in ZLI. */
function checkGroup(projection: RuntimeProjection, group: Pick<BuddyGroup, "buddyIds" | "leadId" | "projectId">): void {
  for (const buddyId of group.buddyIds) {
    const member = requireBuddy(projection, buddyId);
    if (member.archived) throw new DomainError("buddy_missing", `${member.name} was removed from the team.`);
  }
  if (!group.buddyIds.includes(group.leadId)) throw new DomainError("group_lead", "The lead has to be in the group.");
  if (group.projectId && !projection.projects.some((project) => project.projectId === group.projectId))
    throw new DomainError("project_missing", "That project is not in ZLI.");
}

function requireBuddy(projection: RuntimeProjection, buddyId: string): BuddyProjection {
  const buddy = findBuddy(projection, buddyId);
  if (!buddy) throw new DomainError("buddy_missing", `No buddy with id ${buddyId}.`);
  return buddy;
}

function requireChat(projection: RuntimeProjection, threadId: string): void {
  if (!projection.threads.some((thread) => thread.threadId === threadId))
    throw new DomainError("thread_missing", "That chat no longer exists.");
}

function findTask(projection: RuntimeProjection, taskId: string): TaskProjection | undefined {
  return (projection.tasks ?? []).find((task) => task.taskId === taskId);
}

function requireTask(projection: RuntimeProjection, taskId: string): TaskProjection {
  const task = findTask(projection, taskId);
  if (!task) throw new DomainError("task_missing", `No job with id ${taskId}.`);
  return task;
}

function requireOpenTask(projection: RuntimeProjection, taskId: string): TaskProjection {
  const task = requireTask(projection, taskId);
  if (!isOpenTask(task)) throw new DomainError("task_closed", "This job has ended.");
  return task;
}

function requireRoutine(projection: RuntimeProjection, routineId: string) {
  const routine = (projection.routines ?? []).find((candidate) => candidate.routineId === routineId);
  if (!routine) throw new DomainError("routine_missing", `No routine with id ${routineId}.`);
  return routine;
}

/** A note goes into every brief the buddy reads, so one that could steer or leak is never kept. */
function safeNote(text: string): string {
  const check = screenNote(text);
  if (!check.ok) throw new DomainError("memory_unsafe", `Not kept: ${check.reason}`);
  return check.text;
}
