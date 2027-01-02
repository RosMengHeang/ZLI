import { randomUUID } from "node:crypto";

import type { DesktopWarning, DesktopWarningAnswer } from "@zli-v2/contracts";

export type WarningAsk = Omit<DesktopWarning, "requestId">;

export type WarningRequestsHost = {
  /** Whether the person can see the window, so a question in it would be noticed. */
  canShow(): boolean;
  /** Shows the open question in the window, or clears it when undefined. */
  show(warning: DesktopWarning | undefined): void;
  /** Asks in a system dialog, for a window that cannot. */
  askNatively(ask: WarningAsk): Promise<boolean>;
  readonly newId?: () => string;
  /** How long the page has to say the question is on screen. */
  readonly showWithinMs?: number;
};

/**
 * Asks the person before work stops or something is deleted, in ZLI's own window. Quitting has to work while the
 * page is hidden, frozen, or crashed, so a page that does not show the question in time hands it to a system dialog.
 * Questions wait for each other, and nothing counts as a yes except the person's own answer.
 */
export class WarningRequests {
  #open: { warning: DesktopWarning; settle(answer: boolean | undefined): void; shown(): void } | undefined;
  #last: Promise<unknown> = Promise.resolve();

  constructor(private readonly host: WarningRequestsHost) {}

  current(): DesktopWarning | undefined {
    return this.#open?.warning;
  }

  ask(ask: WarningAsk): Promise<boolean> {
    const answer = this.#last.then(() => this.#askNow(ask));
    this.#last = answer.catch(() => undefined);
    return answer;
  }

  /** The page has the question on screen, so it can take as long as the person needs. */
  shown(requestId: string): void {
    if (this.#open?.warning.requestId === requestId) this.#open.shown();
  }

  answer(answer: DesktopWarningAnswer): void {
    if (this.#open?.warning.requestId === answer.requestId) this.#open.settle(answer.confirmed);
  }

  /** The page stopped answering, so the open question moves to a system dialog. */
  pageLost(): void {
    this.#open?.settle(undefined);
  }

  /** The person put the window away without answering, which is not a yes. */
  windowHidden(): void {
    this.#open?.settle(false);
  }

  async #askNow(ask: WarningAsk): Promise<boolean> {
    if (!this.host.canShow()) return this.host.askNatively(ask);
    const warning: DesktopWarning = { requestId: (this.host.newId ?? randomUUID)(), ...ask };
    const answer = await new Promise<boolean | undefined>((settle) => {
      const timer = setTimeout(() => settle(undefined), this.host.showWithinMs ?? 2_000);
      this.#open = {
        warning,
        shown: () => clearTimeout(timer),
        settle: (given) => {
          clearTimeout(timer);
          settle(given);
        },
      };
      this.host.show(warning);
    });
    this.#open = undefined;
    this.host.show(undefined);
    return answer ?? this.host.askNatively(ask);
  }
}
