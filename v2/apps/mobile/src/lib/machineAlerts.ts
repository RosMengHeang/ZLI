import { type AgentAlert, machineAlert, plainReply } from "@zli-v2/client-runtime";
import type { PhoneMachine, PhoneMachineChat } from "@zli-v2/remote-protocol";

/**
 * What changed on the other machines that the person would want to hear about, from the list the desktop
 * sends while the app is connected. `answered` are the alerts whose chat no longer waits. Without a list
 * from this connection there is nothing to compare: the desktop pushed what happened before it.
 */
export function machineAlerts(
  previous: readonly PhoneMachine[] | undefined,
  next: readonly PhoneMachine[] | undefined,
): { alerts: AgentAlert[]; answered: string[] } {
  const alerts: AgentAlert[] = [];
  const answered: string[] = [];
  if (!previous || !next || previous === next) return { alerts, answered };
  const known = new Map(previous.map((machine) => [machine.id, machine]));
  for (const machine of next) {
    const before = known.get(machine.id);
    if (!before || before === machine) continue;
    const chats = new Map(before.chats.map((chat) => [chat.threadId, chat]));
    // A machine that had no chats yet may only now have loaded them, so none of them is news.
    const loaded = before.state === "connected" && before.chats.length > 0;
    for (const chat of machine.chats) {
      const old = chats.get(chat.threadId);
      if (old === chat) continue;
      const change = old || loaded ? chatAlert(old, chat) : undefined;
      if (change) alerts.push(machineAlert(change, machine));
      else if (old?.needsYou && !chat.needsYou) {
        answered.push(machineAlert({ ...base(chat), kind: "question", state: "", body: "" }, machine).key);
      }
    }
  }
  return { alerts, answered };
}

/** One notification per chat, so its newest news replaces the older. */
function base(chat: PhoneMachineChat): Pick<AgentAlert, "key" | "threadId" | "title"> {
  return { key: chat.threadId, threadId: chat.threadId, title: chat.title };
}

function chatAlert(old: PhoneMachineChat | undefined, chat: PhoneMachineChat): AgentAlert | undefined {
  if (chat.needsYou) {
    // Another text while it waits is another request.
    if (old?.needsYou && old.text === chat.text) return undefined;
    // The list does not say whether it asks for approval or an answer, and both alert the same way.
    return { ...base(chat), kind: "question", state: "Needs you", body: chat.text ?? "Waiting for you" };
  }
  if (!old || old.status === chat.status) return undefined;
  const place = chat.branch ?? "Open it to see what happened.";
  if (chat.status === "failed") {
    const reason = chat.text?.replace(/^Failed(?:: )?/u, "");
    return { ...base(chat), kind: "failed", state: "Failed", body: reason || place };
  }
  if (chat.status === "stopped" && old.status !== "failed") {
    return { ...base(chat), kind: "stopped", state: "Stopped", body: place };
  }
  if (old.status === "working" && chat.status === "idle") {
    return { ...base(chat), kind: "finished", state: "Finished", body: plainReply(chat.text ?? "").trim() || place };
  }
  return undefined;
}
