// @vitest-environment jsdom
import type { ThreadRequestProjection } from "@zli-v2/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ZliBridge } from "../runtime/bridge.js";
import { RuntimeProvider } from "../runtime/RuntimeProvider.js";
import { RequestCard } from "./RequestCard.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const threadId = "50000000-0000-4000-8000-000000000001";
const request = {
  requestId: "zli-secret-1",
  threadId,
  kind: "user-input",
  payload: {
    title: "Needs a secret: STRIPE_API_KEY",
    secret: {
      name: "STRIPE_API_KEY",
      reason: "To test the webhook",
      url: "https://dashboard.stripe.com/apikeys",
      envFile: ".env.local",
    },
  },
} as unknown as ThreadRequestProjection;

describe("SecretCard", () => {
  let root: Root;
  let host: HTMLElement;
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  const render = (respond: () => unknown) => {
    const sent: Record<string, unknown>[] = [];
    const bridge = {
      runtime: {
        dispatch: async (message: { command: Record<string, unknown> }) => {
          sent.push(message.command);
          return respond();
        },
        onProjection: () => () => undefined,
        getProjection: async () => undefined,
      },
      app: {},
    } as unknown as ZliBridge;
    const onAnswer = vi.fn();
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() =>
      root.render(
        <RuntimeProvider bridge={bridge}>
          <RequestCard
            request={request}
            provider="codex"
            displayName="Codex"
            onRespond={async () => undefined}
            onAnswer={onAnswer}
          />
        </RuntimeProvider>,
      ),
    );
    return { sent, onAnswer };
  };
  const field = () => host.querySelector("textarea") as HTMLTextAreaElement;
  const type = (value: string) =>
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(field(), value);
      field().dispatchEvent(new Event("input", { bubbles: true }));
    });
  const click = (name: string) =>
    act(async () => {
      const button = [...host.querySelectorAll("button")].find(
        (entry) => entry.textContent === name || entry.getAttribute("aria-label") === name,
      );
      button?.click();
    });

  it("hides the value and sends it only through secrets.answer", async () => {
    const { sent, onAnswer } = render(() => ({ accepted: true, commandId: "c", result: { saved: true } }));
    expect(host.textContent).toContain("Codex needs a secret");
    expect(host.textContent).toContain("Get it from dashboard.stripe.com");
    expect(host.textContent).toContain(".env.local, where it stays unencrypted");
    expect(field().className).toBe("is-masked");
    await click("Show the secret");
    expect(field().className).toBe("");

    await click("Save secret");
    expect(sent).toEqual([]);
    type("sk_test_1\nline2");
    await act(async () => host.querySelector<HTMLInputElement>('input[type="checkbox"]')?.click());
    await click("Save secret");
    expect(sent).toEqual([
      { type: "secrets.answer", threadId, requestId: "zli-secret-1", value: "sk_test_1\nline2", keep: true },
    ]);
    expect(onAnswer).not.toHaveBeenCalled();
    expect(field().value).toBe("");
  });

  it("keeps the value when saving fails, and declines without sending it", async () => {
    const { sent } = render(() => ({
      accepted: false,
      commandId: "c",
      error: { code: "invalid_request", message: "Restart ZLI, then try again.", retryable: false },
    }));
    type("sk_test_1");
    await click("Save secret");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Restart ZLI, then try again.");
    expect(field().value).toBe("sk_test_1");
    await click("Decline");
    expect(sent.at(-1)).toEqual({ type: "secrets.answer", threadId, requestId: "zli-secret-1" });
  });
});
