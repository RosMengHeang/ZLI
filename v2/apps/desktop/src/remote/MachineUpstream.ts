import type { ProjectionChange } from "@zli-v2/client-runtime";
import type { ClientWireMessage, RpcResponse, RuntimeProjection } from "@zli-v2/contracts";

/** What a phone connection sends runtime messages to: the loopback socket, or another machine. */
export interface PhoneUpstream {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
}

const OPEN = 1;
const CLOSED = 3;

export type MachineUpstreamOptions = {
  name: string;
  projection(): RuntimeProjection | undefined;
  subscribe(listener: (projection: RuntimeProjection, change: ProjectionChange) => void): () => void;
  /** Runs a command there, after the checks every remote command gets. */
  dispatch(request: unknown): Promise<RpcResponse>;
  /** Gets what a runtime connection would have sent. */
  receive(message: unknown): void;
  onClose?(): void;
};

/**
 * Another machine's runtime behind the messages of a runtime connection. The desktop already keeps that machine's
 * projection up to date, so a phone reads it from here instead of a second link to the machine.
 */
export class MachineUpstream implements PhoneUpstream {
  readonly #options: MachineUpstreamOptions;
  #stop: (() => void) | undefined;
  #closed = false;

  constructor(options: MachineUpstreamOptions) {
    this.#options = options;
  }

  get readyState(): number {
    return this.#closed ? CLOSED : OPEN;
  }

  /** The gateway checked the message before it gets here. */
  send(data: string): void {
    if (this.#closed) return;
    const message = JSON.parse(data) as ClientWireMessage;
    switch (message.type) {
      case "subscribe":
        this.#stop ??= this.#options.subscribe((projection, change) => {
          this.#receive(
            change.kind === "event" ? { type: "event", envelope: change.envelope } : { type: "projection", projection },
          );
        });
        this.#sendProjection();
        return;
      case "projection.get":
        this.#sendProjection();
        return;
      case "command": {
        const { request } = message;
        void this.#options
          .dispatch(request)
          .catch(
            (): RpcResponse => ({
              commandId: request.commandId,
              accepted: false,
              error: {
                code: "unavailable",
                // The machine's own error can name its address.
                message: `${this.#options.name} did not answer. Try again in a moment.`,
                retryable: true,
              },
            }),
          )
          .then((response) => this.#receive({ type: "response", response }));
        return;
      }
      default:
        return;
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#stop?.();
    this.#stop = undefined;
    this.#options.onClose?.();
  }

  #sendProjection(): void {
    const projection = this.#options.projection();
    if (projection) this.#receive({ type: "projection", projection });
  }

  #receive(message: unknown): void {
    if (!this.#closed) this.#options.receive(message);
  }
}
