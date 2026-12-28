import { createHash } from "node:crypto";

import { describeRequest, machineChats, runningStep } from "@zli-v2/client-runtime";
import {
  CLOUD_PROVIDER_PLANS,
  type MachineLinkState,
  type RemoteMachineConfig,
  type RuntimeProjection,
} from "@zli-v2/contracts";
import {
  MAX_PHONE_MACHINE_CHATS,
  MAX_PHONE_MACHINES,
  type PhoneMachine,
  type PhoneMachineChat,
} from "@zli-v2/remote-protocol";

const TITLE_CHARS = 120;
const TEXT_CHARS = 200;
const LOOKS_LIKE_ADDRESS = /@|\b\d{1,3}(?:\.\d{1,3}){3}\b|[0-9a-f]*:[0-9a-f]*:/iu;
const GENERIC_NAME = "Remote computer";

/** The parts of a machine the list is made from. */
export type ListedMachine = {
  readonly config: RemoteMachineConfig;
  summary(): { link: MachineLinkState };
  projection(): RuntimeProjection | undefined;
};

/** The id a phone gets. ZLI's own machine id holds the host's name or the provider's id for a sandbox. */
export function phoneMachineId(machineId: string): string {
  return createHash("sha256").update(`zli-phone-machine:${machineId}`).digest("base64url").slice(0, 22);
}

/**
 * What a phone calls each machine. A machine added by address is labelled with that address until the person renames
 * it, so such a label is replaced.
 */
export function phoneMachineNames(configs: readonly RemoteMachineConfig[]): Map<string, string> {
  const names = new Map<string, string>();
  let unnamed = 0;
  for (const config of configs) {
    if (!namesAddress(config)) {
      names.set(config.machineId, config.label);
      continue;
    }
    unnamed += 1;
    names.set(config.machineId, unnamed === 1 ? GENERIC_NAME : `${GENERIC_NAME} ${unnamed}`);
  }
  return names;
}

function namesAddress({ label, host, direct, cloud, peer }: RemoteMachineConfig): boolean {
  if (LOOKS_LIKE_ADDRESS.test(label)) return true;
  const text = label.toLowerCase();
  const secret = [
    direct?.hostName,
    cloud?.remoteId,
    ...(peer?.hosts ?? []),
    // A bare alias such as devbox is a name; one with a dot is where the machine is.
    host.includes(".") ? host : undefined,
  ];
  return secret.some((value) => value !== undefined && text.includes(value.toLowerCase()));
}

export function phoneMachineState(link: MachineLinkState): PhoneMachine["state"] {
  if (link === "connected") return "connected";
  return link === "checking" || link === "connecting" ? "connecting" : "offline";
}

/** The machines and their chats for a phone. Machines with chats to show come first when there are too many. */
export function phoneMachineList(machines: readonly ListedMachine[]): PhoneMachine[] {
  const names = phoneMachineNames(machines.map((machine) => machine.config));
  const list = machines.map((machine): PhoneMachine => {
    const projection = machine.projection();
    return {
      id: phoneMachineId(machine.config.machineId),
      name: names.get(machine.config.machineId) ?? GENERIC_NAME,
      kind: machine.config.cloud ? CLOUD_PROVIDER_PLANS[machine.config.cloud.provider].kind : "computer",
      state: phoneMachineState(machine.summary().link),
      chats: projection ? chatsOf(projection) : [],
    };
  });
  if (list.length <= MAX_PHONE_MACHINES) return list;
  return [...list]
    .sort((left, right) => Number(right.chats.length > 0) - Number(left.chats.length > 0))
    .slice(0, MAX_PHONE_MACHINES);
}

function chatsOf(projection: RuntimeProjection): PhoneMachineChat[] {
  const threads = new Map(projection.threads.map((thread) => [String(thread.threadId), thread]));
  const chats = machineChats(projection).slice(0, MAX_PHONE_MACHINE_CHATS);
  const lastSaid = new Map<string, string>();
  const lastAt = new Map<string, string>();
  for (const message of projection.messages ?? []) {
    if (message.createdAt) lastAt.set(message.threadId, message.createdAt);
    if (message.role === "assistant" && message.text.trim()) lastSaid.set(message.threadId, message.text);
  }
  return chats.map((chat) => {
    const thread = threads.get(chat.threadId);
    const request = projection.requests?.find((entry) => entry.threadId === chat.threadId);
    let text: string | undefined;
    if (thread && request) text = describeRequest(thread, request).body;
    else if (thread?.status === "waiting") text = "Waiting for you";
    else if (thread?.status === "failed") text = thread.errorMessage ? `Failed: ${thread.errorMessage}` : "Failed";
    else if (thread?.status === "working") {
      // The step, never the reply being written: that would send the whole list again for every few words.
      const step = runningStep((projection.activities ?? []).filter((entry) => entry.threadId === chat.threadId));
      text = step && step.kind !== "reasoning" ? step.title : "Working";
    } else text = lastSaid.get(chat.threadId);
    const line = text && oneLine(text, TEXT_CHARS);
    const at = lastAt.get(chat.threadId) ?? chat.updatedAt;
    return {
      threadId: chat.threadId,
      title: oneLine(chat.title, TITLE_CHARS) || "New chat",
      provider: chat.provider,
      ...(chat.project ? { project: chat.project.slice(0, 120) } : {}),
      ...(chat.branch ? { branch: chat.branch.slice(0, 200) } : {}),
      status: chat.status,
      needsYou: request !== undefined || chat.status === "waiting",
      ...(line ? { text: line } : {}),
      ...(at ? { lastAt: at } : {}),
    };
  });
}

function oneLine(text: string, limit: number): string {
  // Only the start can show, so a long reply is not scanned whole.
  const line = text
    .slice(0, limit * 4)
    .replace(/\s+/gu, " ")
    .trim();
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
}
