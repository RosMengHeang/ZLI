import { RuntimeProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { ids, sampleProjection } from "./fixtures.js";
import { agentFromLink, agentLink, liveCommand, liveStatus } from "./liveStatus.js";

function withRequests(projection: RuntimeProjection, requests: unknown[]): RuntimeProjection {
  return RuntimeProjection.parse({ ...projection, requests });
}

/** Room for every short request below. */
const ROOM = 60;

function asking(provider: string, payload: Record<string, unknown>, room = ROOM) {
  const base = withRequests(sampleProjection(), [
    { requestId: "a1", threadId: ids.waiting, kind: "approval", payload },
  ]);
  const threads = base.threads.map((thread) => (thread.threadId === ids.waiting ? { ...thread, provider } : thread));
  const projection = { ...base, threads };
  const status = liveStatus(projection, room);
  return { projection, detail: status?.detail, actions: status?.actions.map((action) => action.label) };
}

describe("liveStatus", () => {
  it("features the agent asking for approval, with Approve and Reject", () => {
    expect(liveStatus(sampleProjection(), ROOM)).toEqual({
      threadId: ids.waiting,
      needsYou: true,
      agent: "Claude Code",
      state: "Asks to continue",
      detail: "Run a command: rm -rf build",
      badge: "Needs you",
      others: undefined,
      count: 1,
      actions: [
        { target: "respond/r1/approve", label: "Approve", kind: "approve" },
        { target: "respond/r1/reject", label: "Reject", kind: "reject" },
      ],
    });
  });

  it("shows a quiet Working status without per-step command details when nobody needs you", () => {
    expect(liveStatus({ ...sampleProjection(), requests: [] })).toEqual({
      threadId: ids.working,
      needsYou: false,
      agent: "Codex",
      state: "Working",
      detail: "Working",
      badge: "Working",
      others: undefined,
      count: 1,
      actions: [{ target: `stop/${ids.working}`, label: "Stop", kind: "stop" }],
    });
  });

  it("puts an approval ahead of an older question", () => {
    const projection = withRequests(sampleProjection(), [
      { requestId: "q1", threadId: ids.working, kind: "user-input", payload: { question: "Which port?" } },
      ...(sampleProjection().requests ?? []),
    ]);
    const status = liveStatus(projection);
    expect(status?.threadId).toBe(ids.waiting);
    expect(status?.others).toBeUndefined();
    expect(status?.count).toBe(1);
  });

  it("offers Stop for a question, which needs typing on the phone", () => {
    const projection = withRequests(sampleProjection(), [
      { requestId: "q1", threadId: ids.working, kind: "user-input", payload: { question: "Which port?" } },
    ]);
    expect(liveStatus(projection)).toMatchObject({
      threadId: ids.working,
      state: "Has a question",
      detail: "Which port?",
      actions: [{ target: `stop/${ids.working}`, label: "Stop", kind: "stop" }],
    });
  });

  it("uses the provider's own approve and decline choices", () => {
    const projection = withRequests(sampleProjection(), [
      { requestId: "c1", threadId: ids.working, kind: "approval", payload: { command: ["npm", "publish"] } },
    ]);
    expect(liveStatus(projection, ROOM)?.actions).toEqual([
      { target: "respond/c1/accept", label: "Approve", kind: "approve" },
      { target: "respond/c1/decline", label: "Decline", kind: "reject" },
    ]);
  });

  it("finds the refusal among ACP options", () => {
    const projection = withRequests(sampleProjection(), [
      {
        requestId: "a1",
        threadId: ids.waiting,
        kind: "approval",
        payload: {
          toolName: "Edit",
          input: { path: "a.ts" },
          options: [
            { optionId: "always", name: "Always allow", kind: "allow_always" },
            { optionId: "once", name: "Allow once", kind: "allow_once" },
            { optionId: "no", name: "Reject", kind: "reject_once" },
          ],
        },
      },
    ]);
    expect(liveStatus(projection, ROOM)?.actions).toEqual([
      { target: "respond/a1/once", label: "Allow once", kind: "approve" },
      { target: "respond/a1/no", label: "Reject", kind: "reject" },
    ]);
  });

  it("offers Reject and Open, never Approve, when the request does not fit whole", () => {
    const command = `echo ${"a".repeat(40)} && rm -rf ~`;
    expect(asking("claude-code", { toolName: "Bash", input: { command } })).toMatchObject({
      detail: `Open to review. Run a command: ${command}`,
      actions: ["Reject", "Open"],
    });
    const fits = { toolName: "Bash", input: { command: "pnpm test" } };
    expect(asking("claude-code", fits).actions).toEqual(["Approve", "Reject"]);
    // No display said how much it shows, so nothing can be approved there.
    expect(asking("claude-code", fits, 0).actions).toEqual(["Reject", "Open"]);
    // Wide letters take more of the line than their count.
    expect(asking("claude-code", { toolName: "Bash", input: { command: "W".repeat(30) } }).actions).toEqual([
      "Reject",
      "Open",
    ]);
  });

  it("never offers Approve for a request with a line break, or one that says nothing", () => {
    expect(asking("claude-code", { toolName: "Bash", input: { command: "ls\nrm -rf ~" } }).actions).toEqual([
      "Reject",
      "Open",
    ]);
    expect(asking("codex", { reason: "Tidy up" }).actions).toEqual(["Decline", "Open"]);
    const options = [{ optionId: "once", name: "Allow", kind: "allow_once" }];
    expect(asking("gemini", { toolName: "ls", input: {}, options }).actions).toEqual(["Open"]);
  });

  it("shows every part of a request it lets the person approve, hidden characters too", () => {
    expect(asking("codex", { command: "npm publish", cwd: "/work/app" })).toMatchObject({
      detail: "Run a command: npm publish · In /work/app",
      actions: ["Approve", "Decline"],
    });
    expect(asking("codex", { command: "ls \u202Ecod", cwd: "/w" }).detail).toBe(
      "Run a command: ls \\u{202e}cod · In /w",
    );
  });

  it("leaves choices that last to the app, and takes Decline and stop for a no when there is no other", () => {
    const options = [
      { optionId: "always", name: "Always allow", kind: "allow_always" },
      { optionId: "no", name: "Reject", kind: "reject_once" },
    ];
    expect(asking("gemini", { toolName: "Edit", input: { path: "a.ts" }, options }).actions).toEqual([
      "Reject",
      "Open",
    ]);
    expect(asking("codex", { command: "ls", availableDecisions: ["accept", "cancel"] }).actions).toEqual([
      "Approve",
      "Decline and stop",
    ]);
  });

  it("counts a waiting agent as needing you", () => {
    const base = { ...sampleProjection(), requests: [] };
    const projection = {
      ...base,
      threads: base.threads.map((thread) =>
        thread.threadId === ids.waiting ? { ...thread, status: "waiting" as const } : thread,
      ),
    };
    expect(liveStatus(projection)).toMatchObject({
      threadId: ids.waiting,
      needsYou: true,
      state: "Needs you",
      detail: "On feature/login",
      others: undefined,
      count: 1,
    });
  });

  it("focuses on one working agent with plain Working text and no ticking timer", () => {
    const base = { ...sampleProjection(), requests: [] };
    const projection = {
      ...base,
      threads: base.threads.map((thread) =>
        thread.threadId === ids.waiting
          ? { ...thread, status: "starting" as const, updatedAt: "2026-01-02T00:00:00Z" }
          : { ...thread, updatedAt: "2026-01-01T00:00:00Z" },
      ),
    };
    expect(liveStatus(projection)).toMatchObject({
      threadId: ids.waiting,
      state: "Working",
      detail: "Working",
      badge: "Working",
      others: undefined,
      count: 1,
    });
  });

  it("is empty when no agent works or waits", () => {
    const base = { ...sampleProjection(), requests: [] };
    const idle = {
      ...base,
      threads: base.threads.map((thread) =>
        thread.status === "working" ? { ...thread, status: "idle" as const } : thread,
      ),
    };
    expect(liveStatus(idle)).toBeUndefined();
    expect(liveStatus(undefined)).toBeUndefined();
  });
});

describe("liveCommand", () => {
  it("answers a request that is still open", () => {
    expect(liveCommand(sampleProjection(), "respond/r1/reject")).toEqual({
      type: "thread.respond",
      threadId: ids.waiting,
      requestId: "r1",
      decision: { approved: false },
    });
  });

  it("drops an answer to a request that is already gone", () => {
    expect(liveCommand({ ...sampleProjection(), requests: [] }, "respond/r1/approve")).toBeUndefined();
    expect(liveCommand(sampleProjection(), "respond/r1/missing")).toBeUndefined();
  });

  it("sends an approval only for a request the status shows whole", () => {
    const approved = (command: string, key: string) =>
      liveCommand(
        asking("claude-code", { toolName: "Bash", input: { command } }).projection,
        `respond/a1/${key}`,
        ROOM,
      );
    expect(approved("pnpm test", "approve")).toMatchObject({ decision: { approved: true } });
    expect(approved("pnpm test\nrm -rf ~", "approve")).toBeUndefined();
    expect(approved("pnpm test\nrm -rf ~", "reject")).toMatchObject({ decision: { approved: false } });
    expect(approved("pnpm test", "session")).toBeUndefined();
  });

  it("stops an agent that is still running", () => {
    expect(liveCommand(sampleProjection(), `stop/${ids.working}`)).toEqual({
      type: "thread.stop",
      threadId: ids.working,
    });
    expect(liveCommand(sampleProjection(), `stop/${ids.stopped}`)).toBeUndefined();
  });

  it("ignores targets it did not make", () => {
    expect(liveCommand(sampleProjection(), "__expo_widgets_target_0")).toBeUndefined();
    expect(liveCommand(sampleProjection(), "stop/%E0%A4%A")).toBeUndefined();
    expect(liveCommand(undefined, `stop/${ids.working}`)).toBeUndefined();
  });
});

describe("agentLink", () => {
  it("round-trips the agent id", () => {
    expect(agentLink(ids.working)).toBe(`zli-remote://agent/${ids.working}`);
    expect(agentFromLink(agentLink(ids.working))).toBe(ids.working);
  });

  it("ignores other links", () => {
    expect(agentFromLink("zli-remote://settings")).toBeUndefined();
    expect(agentFromLink("https://example.com/agent/1")).toBeUndefined();
    expect(agentFromLink(null)).toBeUndefined();
  });
});
