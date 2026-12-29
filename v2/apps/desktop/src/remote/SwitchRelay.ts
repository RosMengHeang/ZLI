import { readFile, stat } from "node:fs/promises";

import {
  type ChatSwitchAction,
  ChatSwitchAnswer,
  ChatSwitchSummary,
  type RuntimeProjection,
  ThreadId,
} from "@zli-v2/contracts";
import * as z from "zod";

import { WindowRequests } from "./WindowRequests.js";

const MAX_FILE_BYTES = 10 * 1024 * 1024;

const Published = z.object({ switches: z.array(ChatSwitchSummary) });
const Answered = z.object({ requestId: z.number().int(), answer: ChatSwitchAnswer });
const FileInput = z.object({ threadId: ThreadId, path: z.string().min(1).max(4_000) });

export interface SwitchRelayOptions {
  /** Hands the window a phone's request. False when there is no window to take it. */
  send: (request: { requestId: number; action: ChatSwitchAction }) => boolean;
  projection: () => Pick<RuntimeProjection, "queuedMessages"> | undefined;
  onChange: (switches: ChatSwitchSummary[]) => void;
  timeoutMs?: number;
}

/**
 * Sits between the window, which keeps the waiting agent switches and carries them out, and the phones, which show
 * them and ask for changes.
 */
export class SwitchRelay {
  #switches: ChatSwitchSummary[] = [];
  readonly #requests: WindowRequests<ChatSwitchAction, ChatSwitchAnswer>;

  constructor(private readonly options: SwitchRelayOptions) {
    this.#requests = new WindowRequests({ send: options.send, timeoutMs: options.timeoutMs ?? 10_000 });
  }

  summary = (): ChatSwitchSummary[] => this.#switches;

  act = (action: ChatSwitchAction): Promise<ChatSwitchAnswer> => this.#requests.ask(action);

  publish(input: unknown): void {
    this.#switches = Published.parse(input).switches;
    this.options.onChange(this.#switches);
  }

  answer(input: unknown): void {
    const { requestId, answer } = Answered.parse(input);
    this.#requests.answer(requestId, answer);
  }

  /** A queued message's file, so it can go to another agent. Only for a path the runtime recorded on that message. */
  async readFile(input: unknown): Promise<string | undefined> {
    const { threadId, path } = FileInput.parse(input);
    const known = (this.options.projection()?.queuedMessages ?? []).some(
      (message) => message.threadId === threadId && message.attachments?.some((file) => file.path === path),
    );
    if (!known) return undefined;
    try {
      if ((await stat(path)).size > MAX_FILE_BYTES) return undefined;
      return (await readFile(path)).toString("base64");
    } catch {
      return undefined;
    }
  }
}
