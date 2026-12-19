// @vitest-environment jsdom
import type { PullRequestInfo, RuntimeProjection } from "@zli-v2/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { ZliBridge } from "../runtime/bridge.js";
import { RuntimeProvider } from "../runtime/RuntimeProvider.js";
import type { AgentSession } from "../sessions/sessions.js";
import { resetChatPullRequestsForTests } from "./chatPullRequests.js";
import { ChatPullRequestStack } from "./PullRequestStack.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const thread = {
  threadId: "t-1",
  sessionId: "chat-1",
  worktreeId: "00000000-0000-4000-8000-000000000011",
  provider: "droid",
  status: "idle",
  capabilities: {},
  createdAt: "2026-12-11T15:00:00Z",
  updatedAt: "2026-12-11T18:00:00Z",
};
const session = {
  sessionId: "chat-1",
  worktreeId: thread.worktreeId,
  provider: "droid",
  mode: "chat",
  status: "ready",
  thread,
  threads: [thread],
} as unknown as AgentSession;

const pr = (number: number): PullRequestInfo => ({
  number,
  url: `https://github.com/acme/repo/pull/${number}`,
  state: "MERGED",
  isDraft: false,
  title: `Change ${number}`,
});

let root: Root | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  resetChatPullRequestsForTests();
});

async function render(
  messages: RuntimeProjection["messages"],
  props: { shipped?: PullRequestInfo; folderNumber?: number },
  found: readonly PullRequestInfo[] = [],
) {
  const projection = { threads: [thread], messages } as unknown as RuntimeProjection;
  const bridge = {
    runtime: {
      dispatch: async () => ({
        commandId: "00000000-0000-4000-8000-000000000099",
        accepted: true,
        result: { pullRequests: found },
      }),
      getProjection: async () => projection,
      onProjection: () => () => undefined,
    },
  } as unknown as ZliBridge;
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(
      <RuntimeProvider bridge={bridge}>
        <ChatPullRequestStack session={session} {...props} />
      </RuntimeProvider>,
    );
  });
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  return host;
}

const titles = (host: HTMLElement) => [...host.querySelectorAll(".pr-stack-title")].map((node) => node.textContent);

describe("ChatPullRequestStack", () => {
  it("shows the one pull request a chat merged after its folder went back to main", async () => {
    const host = await render([], { shipped: pr(205) });
    expect(titles(host)).toEqual(["Change 205"]);
    expect(host.querySelector(".pr-stack-checks")?.textContent).toBe("Merged");
  });

  it("stays hidden when its only pull request is the folder's, which the Changes block shows", async () => {
    const host = await render([], { shipped: pr(205), folderNumber: 205 });
    expect(host.querySelector(".pr-stack")).toBeNull();
  });

  it("lists every pull request the chat's agent linked", async () => {
    const host = await render(
      [
        {
          messageId: "m-1",
          threadId: thread.threadId,
          role: "assistant",
          text: "[#242](https://github.com/acme/repo/pull/242) and [#243](https://github.com/acme/repo/pull/243)",
        },
      ] as RuntimeProjection["messages"],
      {},
      [pr(243), pr(242)],
    );
    const more = host.querySelector<HTMLButtonElement>(".pr-stack-more");
    expect(more?.textContent).toContain("Show 1 more");
    await act(async () => more?.click());
    expect(titles(host)).toEqual(["Change 243", "Change 242"]);
  });
});
