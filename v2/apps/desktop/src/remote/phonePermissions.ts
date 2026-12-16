import type { PhoneAccess, RuntimeCommand } from "@zli-v2/contracts";
import { isPhoneCommand, type PhoneCommandType } from "@zli-v2/remote-protocol";

type Decision = { kind: "allow" } | { kind: "deny"; reason: string } | { kind: "confirm"; action: string };

const reads = new Set<PhoneCommandType>([
  "thread.attachment.read",
  "terminal.read",
  "terminal.attach",
  "review.refresh",
  "review.git.branches",
  "review.pr.status",
  "review.pr.comments",
  "review.pr.checkLog",
  "files.diff",
  "limits.read",
  "usage.read",
]);

const sensitive: Partial<Record<PhoneCommandType, string>> = {
  "session.delete": "Delete a session",
  "thread.respond": "Answer an agent’s permission request",
  "thread.user-input": "Answer an agent’s question",
  "thread.stop": "Stop an agent",
  "terminal.create": "Open a terminal",
  "terminal.write": "Allow terminal input for this terminal until the phone disconnects",
  "terminal.stop": "Stop a terminal",
  "review.commit": "Commit changes",
  "review.pr.push": "Push changes",
  "review.pr.create": "Open a pull request",
  "buddy.archive": "Archive a buddy",
  "buddy.update": "Change a buddy’s settings",
  "buddy.memory.remove": "Remove a buddy’s saved memory",
  "buddies.group.remove": "Remove a group",
  "buddies.about.remove": "Remove a saved note",
  "task.cancel": "Cancel a task",
  "goal.stop": "Stop a goal",
};

export function phonePermission(access: PhoneAccess, command: RuntimeCommand): Decision {
  const type = command.type;
  if (!isPhoneCommand(type)) return { kind: "deny", reason: "This action is not available on phones." };
  if (reads.has(type)) return { kind: "allow" };
  if (access === "view") return { kind: "deny", reason: "This phone has view-only access." };
  if (command.type === "thread.send" || command.type === "thread.queue") {
    if (command.fromThreadId !== undefined) return { kind: "deny", reason: "Send messages as yourself." };
    if (command.permissionMode === undefined && !(command.type === "thread.queue" && command.steer)) {
      return { kind: "allow" };
    }
  }
  if (access !== "full")
    return { kind: "deny", reason: "This action needs Full access in Phone access on the desktop." };
  if ("permissionMode" in command && command.permissionMode !== undefined) {
    return { kind: "confirm", action: `Run an agent with ${command.permissionMode} permissions` };
  }
  const action = sensitive[type];
  return action ? { kind: "confirm", action } : { kind: "allow" };
}
