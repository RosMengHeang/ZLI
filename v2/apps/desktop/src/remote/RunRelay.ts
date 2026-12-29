import { type PhoneRunAction, PhoneRunAnswer, PhoneRunGroup } from "@zli-v2/contracts";
import * as z from "zod";

import { WindowRequests } from "./WindowRequests.js";

const Published = z.object({ groups: z.array(PhoneRunGroup) });
const Answered = z.object({ requestId: z.number().int(), answer: PhoneRunAnswer });

/** Keeping a run waits for the other agents to exit before their folders can go. */
const TIMEOUT_MS = 60_000;

export interface RunRelayOptions {
  /** Hands the window a phone's request. False when there is no window to take it. */
  send: (request: { requestId: number; action: PhoneRunAction }) => boolean;
  /** Tells the window whether a phone lists the runs, so it works them out only then. */
  sendFollowing: (following: boolean) => void;
  onChange: (groups: PhoneRunGroup[]) => void;
  timeoutMs?: number;
}

/** Sits between the window, which starts, lists and keeps best-of runs, and the phones, which show and ask for them. */
export class RunRelay {
  #groups: PhoneRunGroup[] | undefined;
  #following = false;
  readonly #requests: WindowRequests<PhoneRunAction, PhoneRunAnswer>;

  constructor(private readonly options: RunRelayOptions) {
    this.#requests = new WindowRequests({ send: options.send, timeoutMs: options.timeoutMs ?? TIMEOUT_MS });
  }

  /** What the window last said. Undefined until it has said anything. */
  summary = (): PhoneRunGroup[] | undefined => this.#groups;

  act = (action: PhoneRunAction): Promise<PhoneRunAnswer> => this.#requests.ask(action);

  following = (): boolean => this.#following;

  follow = (following: boolean): void => {
    if (this.#following === following) return;
    this.#following = following;
    this.options.sendFollowing(following);
  };

  publish(input: unknown): void {
    this.#groups = Published.parse(input).groups;
    this.options.onChange(this.#groups);
  }

  answer(input: unknown): void {
    const { requestId, answer } = Answered.parse(input);
    this.#requests.answer(requestId, answer);
  }
}
