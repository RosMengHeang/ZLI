// @vitest-environment jsdom
import type { PullRequestInfo, RuntimeProjection } from "@zli-v2/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { ZliBridge } from "../runtime/bridge.js";
import { RuntimeProvider } from "../runtime/RuntimeProvider.js";
import type { AgentSession } from "../sessions/sessions.js";
import { PullRequestsBlock } from "../shell/OverviewCards.js";
import { resetChatPullRequestsForTests } from "./chatPullRequests.js";
import { useOtherPullRequests } from "./PullRequestStack.js";
import {
  recordShippedPullRequest,
  resetShippedPullRequestsForTests,
  shippedPullRequestOf,
} from "./shippedPullRequests.js";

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

/** The pull requests block with the chat's other pull requests, as the computer column shows it. */
function Block({ shipped, folderNumber }: { shipped?: PullRequestInfo; folderNumber?: number }) {
  const others = useOtherPullRequests(session, shipped, folderNumber);
  const own = folderNumber === undefined ? undefined : pr(folderNumber);
  return <PullRequestsBlock own={own} others={others} onOpen={() => undefined} />;
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  resetChatPullRequestsForTests();
  resetShippedPullRequestsForTests();
});

async function render(
  messages: RuntimeProjection["messages"],
  props: { shipped?: PullRequestInfo; folderNumber?: number },
  found: readonly PullRequestInfo[] = [],
  elsewhere: readonly string[] = [],
) {
  const projection = { threads: [thread], messages } as unknown as RuntimeProjection;
  const bridge = {
    runtime: {
      dispatch: async () => ({
        commandId: "00000000-0000-4000-8000-000000000099",
        accepted: true,
        result: { pullRequests: found, elsewhere },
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
        <Block {...props} />
      </RuntimeProvider>,
    );
  });
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  return host;
}

const titles = (host: HTMLElement) => [...host.querySelectorAll(".ov-pr-title")].map((node) => node.textContent);

describe("useOtherPullRequests", () => {
  it("shows the one pull request a chat merged after its folder went back to main", async () => {
    const host = await render([], { shipped: pr(205) });
    expect(titles(host)).toEqual(["Change 205"]);
    expect(host.querySelector(".ov-pr-state")?.textContent).toBe("Merged");
  });

  it("shows the folder's own pull request once", async () => {
    const host = await render([], { shipped: pr(205), folderNumber: 205 });
    expect(titles(host)).toEqual(["Change 205"]);
  });

  it("forgets a merged pull request of another project that the chat only linked", async () => {
    const url = "https://github.com/other/tool/pull/7";
    recordShippedPullRequest("chat-1", { ...pr(7), url });
    recordShippedPullRequest("chat-2", pr(205));
    await render(
      [
        { messageId: "m-1", threadId: thread.threadId, role: "assistant", text: `They did it in ${url}` },
      ] as RuntimeProjection["messages"],
      {},
      [],
      [url],
    );
    expect(shippedPullRequestOf("chat-1")).toBeUndefined();
    expect(shippedPullRequestOf("chat-2")?.number).toBe(205);
  });

  it("always shows every open pull request, before the finished ones it folds", async () => {
    const open = (number: number): PullRequestInfo => ({ ...pr(number), state: "OPEN" });
    const found = [pr(249), pr(248), open(247), open(246), open(245), open(244)];
    const host = await render(
      [
        {
          messageId: "m-1",
          threadId: thread.threadId,
          role: "assistant",
          text: found.map((pullRequest) => pullRequest.url).join(" "),
        },
      ] as RuntimeProjection["messages"],
      {},
      found,
    );
    expect(titles(host)).toEqual(["Change 247", "Change 246", "Change 245", "Change 244"]);
    expect(host.querySelector(".ov-prs-more")?.textContent).toContain("Show 2 more");
  });

  it("lists every pull request the chat's agent linked", async () => {
    const host = await render(
      [
        {
          messageId: "m-1",
          threadId: thread.threadId,
          role: "assistant",
          text: [240, 241, 242, 243, 244].map((number) => `https://github.com/acme/repo/pull/${number}`).join(" "),
        },
      ] as RuntimeProjection["messages"],
      { folderNumber: 244 },
      [pr(244), pr(243), pr(242), pr(241), pr(240)],
    );
    const more = host.querySelector<HTMLButtonElement>(".ov-prs-more");
    expect(titles(host)).toEqual(["Change 244", "Change 243", "Change 242"]);
    expect(more?.textContent).toContain("Show 2 more");
    await act(async () => more?.click());
    expect(titles(host)).toEqual(["Change 244", "Change 243", "Change 242", "Change 241", "Change 240"]);
  });
});
