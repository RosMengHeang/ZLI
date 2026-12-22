import {
  ASK_CARD_PREFIX,
  type BuddyProjection,
  buddiesInOrder,
  buddyNamed,
  isActiveTask,
  isBuddyHome,
  isOpenTask,
  isTeam,
  jobAccess,
  MAX_TEAM_TASKS,
  type PermissionMode,
  type ProjectProjection,
  primaryBuddy,
  RoutineTrigger,
  type RuntimeProjection,
  stricterAccess,
  type TaskProjection,
  taskLine,
} from "@zli-v2/contracts";
import * as z from "zod";

import { BrowserControlError } from "../browser/BrowserControlActions.js";

export const BUDDY_ACTIONS = [
  "buddydone",
  "buddyask",
  "buddyremember",
  "buddyverdict",
  "buddyhandoff",
  "buddylist",
  "buddyassign",
  "buddystatus",
  "buddyrevise",
  "buddyroutine",
  "buddygoaldone",
  "buddyteamplan",
  "buddystartteam",
] as const;
export type BuddyAction = (typeof BUDDY_ACTIONS)[number];

export type BuddyActionHost = {
  projection(): RuntimeProjection;
  /** The caller's worktree and project, from its cwd. */
  caller(input: Record<string, unknown>, state: RuntimeProjection): { worktreeId: string; project: ProjectProjection };
  /**
   * The chat the call came from, when ZLI could verify it, and what it may do. Unverified, there is no chat: the
   * access is that of the strictest agent in the caller's folder that is no buddy's, or nothing without one.
   */
  askedBy(
    raw: unknown,
    state: RuntimeProjection,
    worktreeId: string,
  ): { threadId?: string; access: PermissionMode | undefined };
  run(command: Record<string, unknown>): Promise<unknown>;
  newId(): string;
};

const Text = (max: number) => z.string().trim().min(1).max(max);
const Inputs = {
  buddydone: z.object({
    checks: z
      .array(z.object({ command: Text(500), passed: z.boolean() }))
      .max(20)
      .optional(),
    remaining: Text(1000).optional(),
    summary: Text(2_000),
    screenshots: z.array(Text(4_000)).max(8).optional(),
    playbook: z.object({ title: Text(120), steps: z.array(Text(300)).min(1).max(12) }).optional(),
  }),
  buddyask: z.object({ question: Text(2_000), options: z.array(Text(200)).max(6).optional() }),
  buddyremember: z.object({ note: Text(400) }),
  buddyverdict: z.object({ verdict: z.enum(["ok", "notes"]), notes: z.array(Text(1_000)).max(20).optional() }),
  buddyhandoff: z.object({ buddy: Text(40).optional(), goal: Text(4_000), project: Text(200).optional() }),
  buddylist: z.object({}),
  buddyassign: z.object({
    buddy: Text(40),
    goal: Text(4_000),
    project: Text(200).optional(),
    baseRef: Text(255).optional(),
  }),
  buddystatus: z.object({ taskId: Text(200).optional() }),
  buddyrevise: z.object({ taskId: Text(200), note: Text(2_000) }),
  buddyroutine: z.object({
    buddy: Text(40),
    goal: Text(4_000),
    project: Text(200).optional(),
    schedule: Text(100).optional(),
    when: z.enum(["ci_failed", "review_requested", "issue_labeled"]).optional(),
    branch: Text(255).optional(),
    label: Text(100).optional(),
  }),
  buddygoaldone: z.object({ summary: Text(2_000) }),
  buddyteamplan: z.object({
    tasks: z
      .array(
        z.object({
          title: Text(200),
          buddy: Text(40).optional(),
          notes: Text(2_000).optional(),
          after: z.array(z.number().int().positive()).max(MAX_TEAM_TASKS).optional(),
        }),
      )
      .min(1, "Give the plan at least one task.")
      .max(MAX_TEAM_TASKS, `A plan holds up to ${MAX_TEAM_TASKS} tasks.`),
    notes: Text(2_000).optional(),
  }),
  buddystartteam: z.object({
    goal: Text(4_000),
    buddies: z.array(Text(40)).max(12).optional(),
    autoStart: z.boolean().optional(),
    project: Text(200).optional(),
  }),
} satisfies Record<BuddyAction, z.ZodType>;

function parse<A extends BuddyAction>(action: A, raw: unknown): z.infer<(typeof Inputs)[A]> {
  const parsed = Inputs[action].safeParse(raw);
  if (!parsed.success) throw new BrowserControlError(parsed.error.issues[0]?.message ?? "Check the tool input.", 400);
  return parsed.data as z.infer<(typeof Inputs)[A]>;
}

/** Words in a goal that suit each kind of buddy, read from its title or name. */
const SUITS: ReadonlyArray<[RegExp, RegExp]> = [
  [/test|qa/iu, /\b(tests?|spec|coverage|flaky|e2e)\b/iu],
  [/doc|writer/iu, /\b(docs?|readme|changelog|release notes|document)\b/iu],
  [/review/iu, /\b(review|check|look over)\b/iu],
  [/release|ship/iu, /\b(release|version|changelog|tag)\b/iu],
  [/triage|bug/iu, /\b(bug|issue|crash|triage)\b/iu],
  [/build|dev|engineer/iu, /\b(build|add|implement|fix|feature|make)\b/iu],
];

/** The buddy that best suits a goal: by title, then the least busy. Never the caller. */
export function suitedBuddy(
  state: RuntimeProjection,
  goal: string,
  exceptBuddyId?: string,
): BuddyProjection | undefined {
  const team = buddiesInOrder(state).filter((buddy) => buddy.buddyId !== exceptBuddyId && buddy.role !== "primary");
  const busy = (buddy: BuddyProjection) =>
    (state.tasks ?? []).filter((task) => task.buddyId === buddy.buddyId && isActiveTask(task)).length;
  const scored = team.map((buddy) => {
    const label = `${buddy.title ?? ""} ${buddy.name}`;
    const fit = SUITS.some(([who, what]) => who.test(label) && what.test(goal)) ? 1 : 0;
    return { buddy, score: fit * 10 - busy(buddy) };
  });
  scored.sort((left, right) => right.score - left.score || left.buddy.order - right.buddy.order);
  return scored[0]?.buddy;
}

function summary(state: RuntimeProjection, task: TaskProjection) {
  const buddy = (state.buddies ?? []).find((candidate) => candidate.buddyId === task.buddyId);
  return {
    taskId: task.taskId,
    buddy: buddy?.name ?? "?",
    status: task.status,
    line: taskLine(task),
    goal: task.goal,
    ...(task.branch ? { branch: task.branch } : {}),
    ...(task.result ? { result: task.result.summary, files: task.result.files } : {}),
    ...(task.pick ? { setup: `${task.pick.model ?? task.pick.provider} · ${task.pick.reason}` } : {}),
  };
}

/** The tools buddies use from inside a job, and the Primary's planning tools. */
export function createBuddyActions(host: BuddyActionHost): Record<BuddyAction, (raw: unknown) => Promise<unknown>> {
  /** The job the caller is working on, found by its worktree. */
  const callerJob = (
    raw: unknown,
    prefer?: "review",
  ): { state: RuntimeProjection; task: TaskProjection; project: ProjectProjection } => {
    const state = host.projection();
    const { worktreeId, project } = host.caller((raw ?? {}) as Record<string, unknown>, state);
    const open = (state.tasks ?? []).filter((task) => task.worktreeId === worktreeId && isOpenTask(task));
    const task =
      open.find((candidate) => prefer === "review" && candidate.kind === "review" && candidate.status === "working") ??
      open.find((candidate) => candidate.status === "working" && candidate.kind !== "review") ??
      open.find((candidate) => candidate.status === "working") ??
      open.at(-1);
    if (!task)
      throw new BrowserControlError(
        "This chat is not a buddy job. Buddy tools work inside jobs that buddies were given.",
        404,
      );
    return { state, task, project };
  };

  /**
   * Any agent outside a buddy job asks on a question card in its own chat. The caller is known only by its worktree,
   * so the card goes to the agent working there now.
   */
  const askInChat = async (
    state: RuntimeProjection,
    worktreeId: string,
    input: { question: string; options?: string[] | undefined },
  ) => {
    const thread = state.threads
      .filter((candidate) => candidate.worktreeId === worktreeId)
      .filter((candidate) => ["working", "starting", "waiting"].includes(candidate.status))
      .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""))[0];
    if (!thread)
      throw new BrowserControlError("No chat of yours is running here. Ask the question in your reply instead.", 404);
    await host.run({
      type: "thread.request",
      request: {
        requestId: `${ASK_CARD_PREFIX}${host.newId()}`,
        threadId: thread.threadId,
        kind: "user-input",
        payload: {
          questions: [
            {
              id: "answer",
              question: input.question,
              options: (input.options ?? []).map((label) => ({ label })),
              isOther: true,
            },
          ],
        },
      },
    });
    return {
      asked: true,
      note: "The person sees a question card in your chat. End your turn now; their answer arrives as your next message.",
    };
  };

  const projectFor = (state: RuntimeProjection, ref: string | undefined, fallback: ProjectProjection) => {
    // "web": the work runs in the buddy's own home, with its own browser.
    if (ref && /^(web|browser|home|internet|online)$/iu.test(ref.trim())) {
      const home = state.projects.find((candidate) => isBuddyHome(candidate));
      if (!home) throw new BrowserControlError("Web jobs are not set up yet. Try again in a moment.", 409);
      return home;
    }
    // A job from a web job or a goal planned from the web goes to a project only when one is named.
    if (!ref && isBuddyHome(fallback)) {
      const projects = state.projects.filter((candidate) => !isBuddyHome(candidate));
      if (projects.length === 1 && projects[0]) return projects[0];
      return fallback;
    }
    if (!ref) return fallback;
    const wanted = ref.toLowerCase();
    const project = state.projects.find(
      (candidate) => candidate.projectId === ref || candidate.name.toLowerCase() === wanted,
    );
    if (!project) throw new BrowserControlError(`No project called ${ref}.`, 404);
    return project;
  };

  const buddyFor = (state: RuntimeProjection, ref: string) => {
    const buddy = buddyNamed(state, ref) ?? (state.buddies ?? []).find((candidate) => candidate.buddyId === ref);
    if (!buddy || buddy.archived)
      throw new BrowserControlError(
        `No buddy called ${ref}. The team: ${buddiesInOrder(state)
          .map((candidate) => candidate.name)
          .join(", ")}.`,
        404,
      );
    return buddy;
  };

  /**
   * The Primary's tools work from its job or from its own chat. A lead's planning turn comes first: it shares
   * the checkout with other jobs, and the jobs it gives out belong to its goal.
   */
  const primaryContext = (raw: unknown) => {
    const state = host.projection();
    const { worktreeId, project } = host.caller((raw ?? {}) as Record<string, unknown>, state);
    const here = (state.tasks ?? []).filter((task) => task.worktreeId === worktreeId && isOpenTask(task));
    const job =
      here.find((task) => task.status === "working" && task.origin.kind === "goal") ??
      here.find((task) => task.status === "working") ??
      here[0];
    return { state, project, job };
  };

  /** The buddy whose chat called, when the call came from a buddy's home with no open job of its own there. */
  const chatBuddy = (raw: unknown): BuddyProjection | undefined => {
    const state = host.projection();
    const { worktreeId } = host.caller((raw ?? {}) as Record<string, unknown>, state);
    const buddy = (state.buddies ?? []).find((candidate) => candidate.home?.worktreeId === worktreeId);
    if (!buddy) return undefined;
    const hasOpenJob = (state.tasks ?? []).some((task) => task.worktreeId === worktreeId && isOpenTask(task));
    return hasOpenJob ? undefined : buddy;
  };

  /**
   * What the caller may do, so putting a buddy to work never gets it more than that. A job counts as its buddy may,
   * whatever this turn runs with: a lead plans read-only and still hands out work.
   */
  const askerOf = (
    raw: unknown,
    state: RuntimeProjection,
  ): { access: PermissionMode; job?: TaskProjection; chat?: BuddyProjection } => {
    const { worktreeId } = host.caller((raw ?? {}) as Record<string, unknown>, state);
    const { threadId, access } = host.askedBy(raw, state, worktreeId);
    const jobs = (state.tasks ?? []).filter((task) => isOpenTask(task));
    // A buddy with more than Read only reads only while it answers a teammate that may do less.
    const chatAccess = (buddy: BuddyProjection): PermissionMode =>
      state.threads?.find((thread) => thread.threadId === buddy.chatThreadId)?.permissionMode === "read-only"
        ? "read-only"
        : buddy.permissionMode;
    if (!threadId) {
      // Any agent can leave its proof out, so the call may come from whoever here may do least, and never counts as
      // one with full access.
      const here = [
        ...jobs.filter((task) => task.worktreeId === worktreeId).map((task) => jobAccess(state, task)),
        ...(state.buddies ?? []).filter((buddy) => buddy.home?.worktreeId === worktreeId).map(chatAccess),
        ...(access ? [access] : []),
      ];
      return { access: here.reduce(stricterAccess, "supervised") };
    }
    const job = jobs.find((task) => task.threadId === threadId);
    if (job) return { access: jobAccess(state, job), job };
    const chat = (state.buddies ?? []).find((buddy) => buddy.chatThreadId === threadId);
    if (!chat) return { access: access ?? "supervised" };
    return chatAccess(chat) === "read-only" ? { access: "read-only" } : { access: chat.permissionMode, chat };
  };

  /**
   * Refuses work for a buddy that may do more than the caller. A job or a buddy's chat may still give it: the new job
   * points back at it, and ZLI holds the job to what the asking buddy may do. A team points back at nobody.
   */
  const mayGive = (raw: unknown, state: RuntimeProjection, buddy: BuddyProjection, pointsBack = true) => {
    const asker = askerOf(raw, state);
    const within = stricterAccess(asker.access, buddy.permissionMode) === buddy.permissionMode;
    if (!within && !(pointsBack && (asker.job || asker.chat)))
      throw new BrowserControlError(
        `${buddy.name} may do more than you may, so you cannot give it work. Tell the person what you would ask; they can send it with @${buddy.name} in any chat.`,
        403,
      );
    return within ? undefined : asker.chat?.chatThreadId;
  };

  return {
    buddydone: async (raw) => {
      const input = parse("buddydone", raw);
      const { task } = callerJob(raw);
      await host.run({
        type: "task.finish",
        taskId: task.taskId,
        summary: input.summary,
        ...(input.checks ? { checks: input.checks } : {}),
        ...(input.remaining ? { remaining: input.remaining } : {}),
        ...(input.screenshots ? { screenshots: input.screenshots } : {}),
      });
      let playbook: string | undefined;
      if (input.playbook) {
        // A playbook that cannot be kept never undoes the finished job: the job is done either way.
        try {
          await host.run({
            type: "buddy.playbook.save",
            buddyId: task.buddyId,
            playbook: { playbookId: host.newId(), projectId: task.projectId, taskId: task.taskId, ...input.playbook },
          });
          playbook = "Playbook kept for the next job like this.";
        } catch (error) {
          playbook = `Playbook not kept: ${error instanceof Error ? error.message : "it was refused"}`;
        }
      }
      return {
        done: true,
        note: `Recorded. End your turn now; the person gets the result card.${playbook ? ` ${playbook}` : ""}`,
      };
    },
    buddyask: async (raw) => {
      const input = parse("buddyask", raw);
      const state = host.projection();
      const { worktreeId } = host.caller((raw ?? {}) as Record<string, unknown>, state);
      const inJob = (state.tasks ?? []).some((task) => task.worktreeId === worktreeId && isOpenTask(task));
      if (!inJob) return askInChat(state, worktreeId, input);
      const { task } = callerJob(raw);
      await host.run({
        type: "task.question.ask",
        taskId: task.taskId,
        questionId: host.newId(),
        text: input.question,
        ...(input.options ? { options: input.options } : {}),
      });
      return {
        asked: true,
        note: "The person sees it in Needs you. End your turn; the answer arrives as your next message.",
      };
    },
    buddyremember: async (raw) => {
      const input = parse("buddyremember", raw);
      // A buddy's own chat runs in its home with no job: what the person told it there is kept at once.
      const chat = chatBuddy(raw);
      if (chat) {
        await host.run({
          type: "buddy.memory.add",
          buddyId: chat.buddyId,
          note: { noteId: host.newId(), text: input.note, source: "told" },
        });
        return { kept: true, note: "Kept. It is in your next chats and jobs." };
      }
      const { task } = callerJob(raw);
      // What a job learns about its project is offered to the person, who keeps it for the buddy's next jobs
      // there. A job reads files and pages anyone could write, so nothing it learns is used before they say so.
      await host.run({
        type: "buddy.memory.propose",
        buddyId: task.buddyId,
        note: {
          noteId: host.newId(),
          text: input.note,
          source: "lesson",
          projectId: task.projectId,
          taskId: task.taskId,
        },
      });
      return { kept: true, note: "Offered to the person. Once they keep it, it is in your next jobs in this project." };
    },
    buddyverdict: async (raw) => {
      const input = parse("buddyverdict", raw);
      const { task } = callerJob(raw, "review");
      if (task.kind !== "review" || !task.parentTaskId)
        throw new BrowserControlError("review_verdict is for review jobs. Use task_done for other jobs.", 409);
      const notes = input.notes ?? [];
      if (input.verdict === "notes" && notes.length === 0)
        throw new BrowserControlError("List the notes the other buddy should fix.", 400);
      await host.run({
        type: "task.review.attach",
        taskId: task.parentTaskId,
        review: { taskId: task.taskId, buddyId: task.buddyId, verdict: input.verdict, notes },
      });
      await host.run({
        type: "task.finish",
        taskId: task.taskId,
        summary: input.verdict === "ok" ? "Looks good." : `Notes: ${notes.join("; ").slice(0, 1_900)}`,
      });
      return { recorded: true };
    },
    buddyhandoff: async (raw) => {
      const input = parse("buddyhandoff", raw);
      const { state, task, project } = callerJob(raw);
      const buddy = input.buddy ? buddyFor(state, input.buddy) : suitedBuddy(state, input.goal, task.buddyId);
      if (!buddy) throw new BrowserControlError("There is no other buddy to hand this to.", 404);
      mayGive(raw, state, buddy);
      const taskId = host.newId();
      await host.run({
        type: "task.assign",
        task: {
          taskId,
          buddyId: buddy.buddyId,
          projectId: projectFor(state, input.project, project).projectId,
          kind: "job",
          goal: input.goal,
          origin: { kind: "agent", ...(task.origin.goalId ? { goalId: task.origin.goalId } : {}) },
          parentTaskId: task.taskId,
          ...(task.branch ? { baseRef: task.branch } : {}),
        },
      });
      return {
        handedTo: buddy.name,
        taskId,
        note: `${buddy.name} starts on its own branch from yours. Its result comes back here as a message; carry on with your part.`,
      };
    },
    buddylist: async () => {
      const state = host.projection();
      return {
        paused: state.buddySettings?.paused ?? false,
        buddies: buddiesInOrder(state).map((buddy) => ({
          name: buddy.name,
          ...(buddy.title ? { title: buddy.title } : {}),
          role: buddy.role,
          engine: buddy.engine.mode === "auto" ? "auto" : `${buddy.engine.mode} ${buddy.engine.provider}`,
          ...(buddy.lastLine ? { latest: buddy.lastLine.text } : {}),
          jobs: (state.tasks ?? [])
            .filter((task) => task.buddyId === buddy.buddyId && isOpenTask(task))
            .map((task) => summary(state, task)),
        })),
      };
    },
    buddyassign: async (raw) => {
      const input = parse("buddyassign", raw);
      const { state, project, job } = primaryContext(raw);
      const team = job?.origin.goalId
        ? (state.goals ?? []).find((goal) => goal.goalId === job.origin.goalId)
        : undefined;
      if (team && isTeam(team) && job?.origin.kind === "goal")
        throw new BrowserControlError("You are planning a team. Hand in the tasks with team_plan instead.", 409);
      const buddy = buddyFor(state, input.buddy);
      const limitedBy = mayGive(raw, state, buddy);
      const taskId = host.newId();
      await host.run({
        type: "task.assign",
        task: {
          taskId,
          buddyId: buddy.buddyId,
          projectId: projectFor(state, input.project, project).projectId,
          kind: "job",
          goal: input.goal,
          // A job a lead gives out belongs to its goal, so the lead hears how it went on its next turn.
          origin: limitedBy
            ? { kind: "buddy", threadId: limitedBy }
            : { kind: "primary", ...(job?.origin.goalId ? { goalId: job.origin.goalId } : {}) },
          ...(job ? { parentTaskId: job.taskId } : {}),
          ...(input.baseRef ? { baseRef: input.baseRef } : {}),
        },
      });
      return { assigned: buddy.name, taskId };
    },
    buddystatus: async (raw) => {
      const input = parse("buddystatus", raw);
      const state = host.projection();
      if (input.taskId) {
        const task = (state.tasks ?? []).find((candidate) => candidate.taskId.startsWith(input.taskId as string));
        if (!task) throw new BrowserControlError(`No job ${input.taskId}.`, 404);
        return summary(state, task);
      }
      const day = new Date(Date.now() - 24 * 60 * 60_000).toISOString();
      return {
        open: (state.tasks ?? []).filter(isOpenTask).map((task) => summary(state, task)),
        finishedToday: (state.tasks ?? [])
          .filter((task) => !isOpenTask(task) && (task.endedAt ?? task.updatedAt) > day)
          .map((task) => summary(state, task)),
      };
    },
    buddyrevise: async (raw) => {
      const input = parse("buddyrevise", raw);
      const state = host.projection();
      const task = (state.tasks ?? []).find((candidate) => candidate.taskId.startsWith(input.taskId));
      if (!task) throw new BrowserControlError(`No job ${input.taskId}.`, 404);
      const most = jobAccess(state, task);
      if (stricterAccess(askerOf(raw, state).access, most) !== most)
        throw new BrowserControlError(
          "That job may do more than you may, so you cannot change it. Tell the person what you would change.",
          403,
        );
      await host.run({ type: "task.revise", taskId: task.taskId, note: input.note });
      return { revised: true };
    },
    buddyroutine: async (raw) => {
      const input = parse("buddyroutine", raw);
      const { state, project } = primaryContext(raw);
      const buddy = buddyFor(state, input.buddy);
      const trigger = RoutineTrigger.safeParse(
        input.schedule
          ? { kind: "schedule", cron: input.schedule }
          : input.when === "ci_failed"
            ? { kind: "ci_failed", branch: input.branch ?? "main" }
            : input.when === "issue_labeled"
              ? { kind: "issue_labeled", label: input.label }
              : { kind: input.when ?? "" },
      );
      if (!trigger.success)
        throw new BrowserControlError(
          'Give schedule as five-field cron, such as "0 9 * * 1-5", or when as ci_failed, review_requested or issue_labeled (with label).',
          400,
        );
      // A routine runs later with the buddy's access. One asked for by an agent with less waits for the person.
      const paused = stricterAccess(askerOf(raw, state).access, buddy.permissionMode) !== buddy.permissionMode;
      const routineId = host.newId();
      await host.run({
        type: "routine.create",
        routine: {
          routineId,
          buddyId: buddy.buddyId,
          projectId: projectFor(state, input.project, project).projectId,
          goal: input.goal,
          trigger: trigger.data,
          paused,
        },
      });
      return {
        created: true,
        routineId,
        note: paused
          ? `It is paused, because ${buddy.name} may do more than you may. Tell the person to turn it on from ${buddy.name}'s page.`
          : "The person sees it under the buddy's routines and can pause or remove it.",
      };
    },
    buddygoaldone: async (raw) => {
      const input = parse("buddygoaldone", raw);
      const { task } = callerJob(raw);
      const goalId = task.origin.goalId;
      if (task.origin.kind !== "goal" || !goalId)
        throw new BrowserControlError("goal_done is for a lead's planning turn on a goal.", 409);
      const state = host.projection();
      const running = (state.tasks ?? []).filter(
        (other) =>
          other.origin.goalId === goalId &&
          other.taskId !== task.taskId &&
          (other.status === "queued" ||
            other.status === "preparing" ||
            other.status === "working" ||
            other.status === "needs_you"),
      );
      if (running.length > 0)
        throw new BrowserControlError(
          `${running.length} job${running.length === 1 ? " is" : "s are"} still running on this goal. End your turn with task_done; you are woken when they finish.`,
          409,
        );
      await host.run({ type: "goal.finish", goalId, summary: input.summary });
      return { done: true, note: "The goal is marked done. Call task_done with one line, then end your turn." };
    },
    buddyteamplan: async (raw) => {
      const input = parse("buddyteamplan", raw);
      const { state, task } = callerJob(raw);
      const goal = (state.goals ?? []).find((entry) => entry.goalId === task.origin.goalId);
      if (task.origin.kind !== "goal" || !goal || !isTeam(goal))
        throw new BrowserControlError("team_plan is for a team lead's planning turn.", 409);
      const ids = input.tasks.map(() => host.newId());
      const plan = input.tasks.map((item, index) => ({
        planTaskId: ids[index],
        ...(item.after?.length
          ? {
              dependsOn: item.after.map((number) => {
                if (number > index || item.after?.indexOf(number) !== item.after?.lastIndexOf(number))
                  throw new BrowserControlError("Use each earlier task number only once in after.", 400);
                return ids[number - 1];
              }),
            }
          : {}),
        title: item.title,
        ...(item.buddy ? { buddyId: buddyFor(state, item.buddy).buddyId } : {}),
        ...(item.notes ? { notes: item.notes } : {}),
      }));
      await host.run({
        type: "goal.plan.submit",
        goalId: goal.goalId,
        plan,
        ...(input.notes ? { notes: input.notes } : {}),
      });
      return {
        planned: plan.length,
        note: goal.team.autoStart
          ? "The plan is going: each task starts as a buddy job. Call task_done with one line, then end your turn."
          : "The person checks the plan and presses Go. Call task_done with one line, then end your turn.",
      };
    },
    buddystartteam: async (raw) => {
      const input = parse("buddystartteam", raw);
      const state = host.projection();
      const lead = primaryBuddy(state);
      if (!lead) throw new BrowserControlError("There is no Primary buddy to lead the team.", 404);
      mayGive(raw, state, lead, false);
      const { project } = host.caller((raw ?? {}) as Record<string, unknown>, state);
      const where = projectFor(state, input.project, project);
      const buddyIds = (input.buddies ?? []).map((name) => buddyFor(state, name).buddyId);
      // A plan that starts by itself works with its buddies' access. For a caller with less, the person checks it.
      const { access } = askerOf(raw, state);
      const checked = buddiesInOrder(state)
        .filter((buddy) => buddyIds.length === 0 || buddyIds.includes(buddy.buddyId))
        .some((buddy) => stricterAccess(access, buddy.permissionMode) !== buddy.permissionMode);
      const autoStart = checked ? false : input.autoStart;
      const goalId = host.newId();
      await host.run({
        type: "goal.create",
        goal: {
          goalId,
          buddyId: lead.buddyId,
          text: input.goal,
          projectId: where.projectId,
          team: {
            ...(buddyIds.length > 0 ? { buddyIds } : {}),
            ...(autoStart !== undefined ? { autoStart } : {}),
          },
        },
      });
      return {
        started: true,
        goalId,
        lead: lead.name,
        note: `The team is set up in ${where.name}. You plan it on your next turn, as a job; the person follows it on the team page. Tell the person in one line, then carry on.`,
      };
    },
  };
}
