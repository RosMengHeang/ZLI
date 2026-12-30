import {
  ClientWireMessage,
  previewMimeType,
  type RpcRequest,
  type RuntimeCommand,
  type RuntimeProjection,
} from "@zli-v2/contracts";

/**
 * Commands a paired phone may send. This is an allowlist: a command type added to the runtime stays
 * blocked for phones until it is listed here. Runtime-internal reports (thread.status, thread.message,
 * worktree.status, browser.*, and the rest) are what the runtime itself records, so a phone that could
 * send them could forge history.
 */
export const PHONE_COMMANDS = [
  "thread.start",
  "thread.send",
  "thread.queue",
  "thread.queue.remove",
  "thread.steer",
  "thread.interrupt",
  "thread.stop",
  "thread.rename",
  "thread.limit.resume",
  "thread.respond",
  "thread.user-input",
  "secrets.answer",
  "secrets.save",
  // The runtime serves only files that one of the thread's own messages carries.
  "thread.attachment.read",
  // Answers only with a page the agent already showed in that chat.
  "thread.visual.read",
  "thread.history",
  // A message for an agent in another chat, from "@" in the message box.
  "thread.a2a",
  "session.delete",
  "worktree.create",
  "worktree.import",
  "terminal.create",
  "terminal.write",
  "terminal.resize",
  "terminal.read",
  "terminal.attach",
  "terminal.stop",
  "review.refresh",
  "review.commit",
  "review.git.branches",
  "review.pr.push",
  "review.pr.status",
  "review.pr.create",
  "review.pr.comments",
  "review.pr.checkLog",
  "review.pr.lookup",
  // Names only, for "@" in the message box.
  "files.list",
  "files.diff",
  "files.readData",
  "files.readImage",
  // Video files only, from the worktree and the folders agents save recordings in.
  "files.readVideo",
  "buddy.chat.send",
  "buddy.create",
  "buddy.update",
  "buddy.archive",
  "buddy.setPrimary",
  "buddy.memory.accept",
  "buddy.memory.add",
  "buddy.memory.remove",
  "buddies.team.send",
  "buddies.group.create",
  "buddies.group.update",
  "buddies.group.remove",
  "buddies.pause",
  "buddies.resume",
  "buddies.quality",
  "buddies.jobs.set",
  "buddies.watch.set",
  "buddies.watch.offered",
  "buddies.watch.mute",
  "buddies.follow.remove",
  "buddies.manage.set",
  "buddies.manage.remove",
  "buddies.manage.stop",
  "buddy.report.pass",
  "buddies.about.add",
  "buddies.about.remove",
  "buddies.team",
  "task.question.answer",
  "task.revise",
  "task.cancel",
  "goal.stop",
  "task.retry",
  "task.assign",
  // What "$" and "#" in the message box list. Phones read skills and issues and never change them.
  "skills.list",
  "issues.sources",
  "issues.list",
  "issues.get",
  "limits.read",
  // Names only: a saved key never leaves the runtime.
  "accounts.list",
  "usage.read",
  // The runtime finds the process itself from the chat's own recorded steps, and refuses any other program.
  "devserver.agentServers",
  "devserver.stopBackground",
  "devserver.stopAgentServer",
] as const satisfies readonly RuntimeCommand["type"][];

export type PhoneCommandType = (typeof PHONE_COMMANDS)[number];

const phoneCommands = new Set<string>(PHONE_COMMANDS);

export function isPhoneCommand(type: string): type is PhoneCommandType {
  return phoneCommands.has(type);
}

export type PhoneMessageDecision =
  | { kind: "forward"; message: ClientWireMessage }
  | { kind: "reject"; commandId: string; reason: string }
  | { kind: "invalid"; reason: string };

/** What the policy reads to check where a command points. */
export type PhonePolicyProjection = Pick<RuntimeProjection, "projects" | "worktrees" | "reviews">;

type PolicyProjection = PhonePolicyProjection | undefined;

/** How the phone reached the desktop, and whether the person allows terminal input from outside the network. */
export interface PhonePolicyOptions {
  route?: "lan" | "relay";
  remoteTerminalInput?: boolean;
}

const REMOTE_TERMINAL_OFF = "Terminal input from outside your network is turned off on the desktop.";

/**
 * Decides what the gateway does with one decrypted message from a phone. `forward` passes it to the
 * runtime, `reject` answers the command with an error, and `invalid` closes the connection, because a
 * well-behaved phone app never sends a message that does not parse.
 */
export function checkPhoneMessage(
  input: unknown,
  projection: PolicyProjection,
  options: PhonePolicyOptions = {},
): PhoneMessageDecision {
  const parsed = ClientWireMessage.safeParse(input);
  if (!parsed.success) {
    // If the phone sent a well-shaped command envelope whose payload failed schema validation (e.g. a name
    // too long or text over limit), answer with a command rejection instead of dropping the WebSocket.
    if (
      typeof input === "object" &&
      input !== null &&
      (input as Record<string, unknown>).type === "command" &&
      typeof (input as Record<string, unknown>).request === "object" &&
      (input as Record<string, unknown>).request !== null
    ) {
      const req = (input as { request: Record<string, unknown> }).request;
      const commandId = typeof req.commandId === "string" && req.commandId.trim() ? req.commandId : undefined;
      const cmdType =
        typeof req.command === "object" && req.command !== null
          ? (req.command as Record<string, unknown>).type
          : undefined;
      if (commandId && typeof cmdType === "string") {
        const issue = parsed.error.issues[0]?.message;
        return { kind: "reject", commandId, reason: issue ?? "The command parameters are not valid." };
      }
    }
    return { kind: "invalid", reason: "The message does not match the runtime protocol." };
  }
  const message = parsed.data;
  switch (message.type) {
    case "hello":
      // The gateway sends its own hello upstream; a phone never holds the runtime token.
      return { kind: "invalid", reason: "Phones do not send a runtime hello directly." };
    case "subscribe":
    case "projection.get":
    case "terminal.attach":
      return { kind: "forward", message };
    case "command": {
      const reason = routeRejection(message.request, options) ?? commandRejection(message.request, projection);
      return reason === undefined
        ? { kind: "forward", message }
        : { kind: "reject", commandId: message.request.commandId, reason };
    }
  }
}

/** What a phone may do in a chat on another machine: talk to it, stop it and answer it. */
export const MACHINE_PHONE_COMMANDS = [
  "thread.send",
  "thread.queue",
  "thread.queue.remove",
  "thread.steer",
  "thread.interrupt",
  "thread.stop",
  "thread.respond",
  "thread.user-input",
  "thread.attachment.read",
  "thread.visual.read",
] as const satisfies readonly PhoneCommandType[];

const machinePhoneCommands = new Set<string>(MACHINE_PHONE_COMMANDS);

/** `checkPhoneMessage` for a connection to another machine. `projection` is that machine's. */
export function checkMachineMessage(
  input: unknown,
  projection: PolicyProjection,
  options: PhonePolicyOptions = {},
): PhoneMessageDecision {
  const decision = checkPhoneMessage(input, projection, options);
  if (decision.kind !== "forward") return decision;
  const { message } = decision;
  if (message.type === "terminal.attach") {
    return { kind: "invalid", reason: "Phones do not open terminals on other computers." };
  }
  if (message.type === "command" && !machinePhoneCommands.has(message.request.command.type)) {
    return {
      kind: "reject",
      commandId: message.request.commandId,
      reason: "From the phone you can only message, stop and answer chats on other computers.",
    };
  }
  return decision;
}

/** A phone on the relay could be anywhere, so it types into terminals only when the desktop allows it. */
function routeRejection(request: RpcRequest, options: PhonePolicyOptions): string | undefined {
  if (options.route !== "relay" || options.remoteTerminalInput === true) return undefined;
  const type = request.command.type;
  return type === "terminal.create" || type === "terminal.write" ? REMOTE_TERMINAL_OFF : undefined;
}

function commandRejection(request: RpcRequest, projection: PolicyProjection): string | undefined {
  const command = request.command;
  if (!isPhoneCommand(command.type)) return `Phones cannot send ${command.type}.`;
  switch (command.type) {
    case "thread.send":
    case "thread.queue":
      // A path attachment can name any file on the desktop, so phones send the file's bytes instead.
      return command.attachments?.some((attachment) => attachment.path !== undefined)
        ? "Phones send attachments as file contents, not desktop paths."
        : undefined;
    case "thread.start": {
      const worktree = projection?.worktrees.find((candidate) => candidate.worktreeId === command.worktreeId);
      if (!worktree) return "That worktree does not exist.";
      if (!samePath(worktree.path, command.cwd)) return "An agent started from a phone runs in its worktree folder.";
      return undefined;
    }
    case "terminal.create": {
      const worktree = projection?.worktrees.find((candidate) => candidate.worktreeId === command.worktreeId);
      if (!worktree) return "That worktree does not exist.";
      if (!samePath(worktree.path, command.cwd)) return "A terminal opened from a phone starts in its worktree folder.";
      if (command.agent || command.args?.length) return "Phones open interactive shells only.";
      return undefined;
    }
    case "worktree.import": {
      // Only the project's own folder, so an agent can work in the current checkout as on the desktop.
      const project = projection?.projects.find((candidate) => candidate.projectId === command.projectId);
      if (!project) return "That project does not exist.";
      if (command.kind !== "checkout" || !samePath(command.path, project.path)) {
        return "Phones can only add the project's own checkout.";
      }
      return undefined;
    }
    case "worktree.create": {
      const project = projection?.projects.find((candidate) => candidate.projectId === command.projectId);
      if (!project) return "That project does not exist.";
      const root = worktreeRoot(project.path);
      if (!samePath(command.workspaceRoot, root)) return "New worktrees go in the project's worktrees folder.";
      if (!isDirectChild(root, command.path)) return "New worktrees go in the project's worktrees folder.";
      return undefined;
    }
    case "review.refresh": {
      if (!hasWorktree(projection, command.worktreeId)) return "That worktree does not exist.";
      // Another base would change what the desktop's Changes panel compares against.
      const review = reviewOf(projection, command.worktreeId);
      if (command.baseRef !== "HEAD" && command.baseRef !== review?.baseRef) {
        return "Phones read changes against the last commit or the base the desktop already compares against.";
      }
      return undefined;
    }
    case "review.commit":
    case "review.git.branches":
    case "review.pr.push":
    case "review.pr.status":
    case "review.pr.create":
    case "review.pr.comments":
    case "review.pr.checkLog":
    case "review.pr.lookup":
    case "files.readImage":
    case "files.readVideo":
    case "files.list":
      return hasWorktree(projection, command.worktreeId) ? undefined : "That worktree does not exist.";
    case "files.readData":
      if (!hasWorktree(projection, command.worktreeId)) return "That worktree does not exist.";
      return previewMimeType(command.path)?.startsWith("image/") ? undefined : "Phones read image files only.";
    case "files.diff": {
      if (!hasWorktree(projection, command.worktreeId)) return "That worktree does not exist.";
      // In a folder without Git history the diff of any file is its whole contents, so phones only
      // read files the review already lists as changed.
      const listed = reviewOf(projection, command.worktreeId)?.files.some((file) => file.path === command.path);
      return listed ? undefined : "Phones read diffs of changed files only.";
    }
    case "buddy.chat.send":
      // `from` marks a message one buddy sent another; the person never writes as a buddy.
      if (command.from !== undefined) return "Phones send buddy messages as the person.";
      return command.attachments?.some((attachment) => attachment.path !== undefined)
        ? "Phones send attachments as file contents, not desktop paths."
        : undefined;
    case "buddies.team.send":
      return command.attachments?.some((attachment) => attachment.path !== undefined)
        ? "Phones send attachments as file contents, not desktop paths."
        : undefined;
    case "task.assign":
      // A job the person gives a buddy from a chat; reviews and the parts of a plan come from the desktop.
      return command.task.kind === "job" && command.task.origin.kind === "chat"
        ? undefined
        : "Phones give buddies jobs from a chat only.";
    case "buddy.create":
      // A buddy made on a phone is a teammate; the Primary changes only through setPrimary.
      return command.buddy.role === "buddy" ? undefined : "Phones make buddies, not a new Primary.";
    case "buddies.about.add":
      // A note the person writes about themselves; buddies add the ones they learn on the desktop.
      return command.note.by === undefined ? undefined : "Phones add notes about you as you.";
    case "buddy.memory.add":
      // Lessons and lookbacks come from the buddy's own work; the person adds what they told it.
      return command.note.source === "you" ? undefined : "Phones add notes as the person.";
    default:
      return undefined;
  }
}

function hasWorktree(projection: PolicyProjection, worktreeId: string): boolean {
  return projection?.worktrees.some((candidate) => candidate.worktreeId === worktreeId) ?? false;
}

function reviewOf(projection: PolicyProjection, worktreeId: string) {
  return projection?.reviews?.find((candidate) => candidate.worktreeId === worktreeId);
}

function trimSeparators(path: string): string {
  return path.replace(/[\\/]+$/u, "");
}

/** Windows paths reach the runtime with either separator, so both compare equal. */
function samePath(left: string, right: string): boolean {
  const normalize = (path: string) => trimSeparators(path).replaceAll("\\", "/");
  return normalize(left) === normalize(right);
}

/** The folder the desktop app creates worktrees in, next to the project folder. */
export function worktreeRoot(projectPath: string): string {
  return `${trimSeparators(projectPath)}-worktrees`;
}

function isDirectChild(root: string, path: string): boolean {
  if (!path.startsWith(root)) return false;
  const separator = path.charAt(root.length);
  if (separator !== "/" && separator !== "\\") return false;
  const name = path.slice(root.length + 1);
  return name.length > 0 && !/[\\/]/u.test(name) && name !== "." && name !== "..";
}
