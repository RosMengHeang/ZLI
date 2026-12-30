import { RuntimeProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { agentAlerts, answeredAlertKeys, shouldShowAlert } from "./alerts.js";
import { ids, sampleProjection } from "./fixtures.js";

function withThread(
  projection: RuntimeProjection,
  threadId: string,
  patch: Partial<RuntimeProjection["threads"][number]>,
): RuntimeProjection {
  return {
    ...projection,
    threads: projection.threads.map((thread) => (thread.threadId === threadId ? { ...thread, ...patch } : thread)),
  };
}

describe("agentAlerts", () => {
  it("treats the first projection as the baseline", () => {
    expect(agentAlerts(undefined, sampleProjection())).toEqual([]);
  });

  it("announces a new approval with the agent's name and what it wants to run", () => {
    const before = { ...sampleProjection(), requests: [] };
    expect(agentAlerts(before, sampleProjection())).toEqual([
      {
        key: "request:r1",
        kind: "approval",
        threadId: ids.waiting,
        title: "Claude Code",
        state: "Asks to continue",
        body: "Run a command: rm -rf build",
      },
    ]);
  });

  it("says nothing when an agent only compacted its chat", () => {
    const messages = [
      { messageId: "c1", threadId: ids.waiting, role: "user", text: "/compact" },
    ] as unknown as RuntimeProjection["messages"];
    const quiet = { ...sampleProjection(), requests: [] };
    const before = withThread(quiet, ids.waiting, { status: "working" });
    const after = withThread(quiet, ids.waiting, { status: "idle" });
    expect(agentAlerts(before, after)).toMatchObject([{ kind: "finished" }]);
    expect(agentAlerts({ ...before, messages }, { ...after, messages })).toEqual([]);
    const broken = withThread(quiet, ids.waiting, { status: "failed", errorMessage: "Signed out" });
    expect(agentAlerts({ ...before, messages }, { ...broken, messages })).toMatchObject([{ kind: "failed" }]);
  });

  it("stays quiet about a report, except where the person asked to be told", () => {
    const before = sampleProjection();
    const report = (kind: string) =>
      ({
        ...before,
        buddies: [{ buddyId: "pip", name: "Pip", role: "primary" }],
        buddyMessages: [
          {
            messageId: "m1",
            buddyId: "pip",
            role: "buddy",
            text: "x",
            at: "2026-12-20T09:00:00.000Z",
            report: { items: [{ itemId: "i1", threadId: ids.working, title: "Login fix", kind, text: "finished." }] },
          },
        ],
      }) as unknown as RuntimeProjection;
    expect(agentAlerts(before, report("finished"))).toEqual([]);
    expect(agentAlerts(before, report("follow"))).toEqual([
      {
        key: "follow:i1",
        kind: "finished",
        threadId: ids.working,
        page: "pip",
        title: "Pip",
        state: "Finished",
        body: "Login fix finished.",
      },
    ]);
    expect(agentAlerts(report("follow"), report("follow"))).toEqual([]);
  });

  it("names and opens the conversation a buddy's news came from, not its hidden thread", () => {
    const chat = (messageId: string, group?: string) => ({
      messageId,
      buddyId: "pip",
      role: "you",
      text: messageId,
      at: "2026-12-20T09:00:00.000Z",
      ...(group ? { group, team: `team-${messageId}` } : {}),
    });
    const alertsFor = (asked: ReturnType<typeof chat>) => {
      const after = {
        ...sampleProjection(),
        buddies: [{ buddyId: "pip", name: "Pip", chatThreadId: ids.waiting }],
        buddyGroups: [{ groupId: "g1", name: "Checkout" }],
        buddyMessages: [asked],
        messages: [
          {
            messageId: "u1",
            threadId: ids.waiting,
            role: "user",
            text: asked.text,
            queueId: `buddy-chat:${asked.messageId}`,
          },
        ],
      } as unknown as RuntimeProjection;
      return agentAlerts({ ...after, requests: [] }, after);
    };
    expect(alertsFor(chat("own"))).toMatchObject([{ page: "pip", title: "Pip" }]);
    const [inGroup] = alertsFor(chat("release", "g1"));
    expect(inGroup).toMatchObject({ page: "group:g1", title: "Pip in Checkout" });
    const context = { active: true, openThreadId: undefined };
    expect(shouldShowAlert(inGroup as never, { ...context, openPage: "group:g1" })).toBe(false);
    expect(shouldShowAlert(inGroup as never, { ...context, openPage: "pip" })).toBe(true);
  });

  it("announces a question with its text", () => {
    const before = sampleProjection();
    const after = RuntimeProjection.parse({
      ...before,
      requests: [
        ...(before.requests ?? []),
        {
          requestId: "q1",
          threadId: ids.working,
          kind: "user-input",
          payload: {
            questions: [
              { id: "db", question: "Which database should the tests use?" },
              { id: "seed", question: "Seed it?" },
            ],
          },
        },
      ],
    });
    expect(agentAlerts(before, after)).toEqual([
      {
        key: "request:q1",
        kind: "question",
        threadId: ids.working,
        title: "Codex",
        state: "Has a question",
        body: "Which database should the tests use? (2 questions)",
      },
    ]);
  });

  it("does not repeat a request it already announced", () => {
    expect(agentAlerts(sampleProjection(), sampleProjection())).toEqual([]);
  });

  it("announces a finished turn with the agent's last reply", () => {
    const before = sampleProjection();
    const after = withThread(before, ids.working, { status: "idle", name: "Login fix" });
    expect(agentAlerts(before, after)).toEqual([
      {
        key: `thread:${ids.working}`,
        kind: "finished",
        threadId: ids.working,
        title: "Login fix",
        state: "Finished",
        body: "Looking at it. Running tests now",
      },
    ]);
  });

  it("stays quiet when a turn ends on a question, because the request says it", () => {
    const before = sampleProjection();
    const after = withThread(before, ids.waiting, { status: "working" });
    expect(agentAlerts(after, before)).toEqual([]);
  });

  it("announces a failure with the agent's error", () => {
    const before = sampleProjection();
    const after = withThread(before, ids.working, { status: "failed", errorMessage: "codex exited with code 1" });
    expect(agentAlerts(before, after)).toMatchObject([
      { kind: "failed", title: "Codex", state: "Failed", body: "codex exited with code 1" },
    ]);
  });

  it("announces a stop with the branch, but not a stop right after a failure", () => {
    const before = sampleProjection();
    const stopped = withThread(before, ids.working, { status: "stopped" });
    expect(agentAlerts(before, stopped)).toMatchObject([
      { kind: "stopped", title: "Codex", state: "Stopped", body: "On feature/login" },
    ]);
    const failed = withThread(before, ids.working, { status: "failed" });
    expect(agentAlerts(failed, withThread(failed, ids.working, { status: "stopped" }))).toEqual([]);
  });
});

describe("answeredAlertKeys", () => {
  it("lists requests that left the projection", () => {
    const answered = { ...sampleProjection(), requests: [] };
    expect(answeredAlertKeys(sampleProjection(), answered)).toEqual(["request:r1"]);
    expect(answeredAlertKeys(undefined, answered)).toEqual([]);
  });
});

describe("shouldShowAlert", () => {
  const alert = { key: "k", kind: "finished", threadId: ids.working, title: "t", state: "s", body: "b" } as const;

  it("shows everything while the app is in the background", () => {
    expect(shouldShowAlert({ ...alert, kind: "stopped" }, { active: false, openThreadId: ids.working })).toBe(true);
  });

  it("skips the agent whose conversation is open, and stops while on screen", () => {
    expect(shouldShowAlert(alert, { active: true, openThreadId: ids.working })).toBe(false);
    expect(shouldShowAlert(alert, { active: true, openThreadId: ids.waiting })).toBe(true);
    expect(shouldShowAlert({ ...alert, kind: "stopped" }, { active: true, openThreadId: undefined })).toBe(false);
  });
});
