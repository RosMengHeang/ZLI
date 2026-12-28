import type { PhoneMachine, PhoneMachineChat } from "@zli-v2/remote-protocol";

/** The new list with every machine and chat that did not change kept as the same object, so only changed rows redraw. */
export function keepMachines(
  previous: readonly PhoneMachine[] | undefined,
  next: readonly PhoneMachine[],
): readonly PhoneMachine[] {
  if (!previous) return next;
  const known = new Map(previous.map((machine) => [machine.id, machine]));
  const kept = next.map((machine) => keepMachine(known.get(machine.id), machine));
  return sameItems(previous, kept) ? previous : kept;
}

function keepMachine(before: PhoneMachine | undefined, machine: PhoneMachine): PhoneMachine {
  if (!before) return machine;
  const known = new Map(before.chats.map((chat) => [chat.threadId, chat]));
  const chats = machine.chats.map((chat) => {
    const old = known.get(chat.threadId);
    return old && sameChat(old, chat) ? old : chat;
  });
  const sameChats = sameItems(before.chats, chats);
  if (sameChats && before.name === machine.name && before.kind === machine.kind && before.state === machine.state)
    return before;
  return { ...machine, chats: sameChats ? before.chats : chats };
}

function sameChat(left: PhoneMachineChat, right: PhoneMachineChat): boolean {
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]) as Set<keyof PhoneMachineChat>;
  return [...keys].every((key) => left[key] === right[key]);
}

function sameItems<Item>(left: readonly Item[], right: readonly Item[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}
