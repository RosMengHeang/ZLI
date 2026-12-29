import { RuntimeProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { ids, sampleProjection } from "./fixtures.js";
import {
  agentFromLink,
  agentLink,
  CHATS_LINK,
  liveCommand,
  liveStatus,
  liveThread,
  targetOfData,
} from "./liveStatus.js";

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
      agent: "New chat",
      state: "Asks to continue",
      detail: "Run a command: rm -rf build",
      badge: "Needs you",
      others: "1 working",
      count: 2,
      url: agentLink({ threadId: ids.waiting }),
      actions: [
        {
          target: `respond/${ids.waiting}/r1/approve/Run%20a%20command%3A%20rm%20-rf%20build`,
          label: "Approve",
          kind: "approve",
        },
        { target: `respond/${ids.waiting}/r1/reject`, label: "Reject", kind: "reject" },
      ],
    });
  });

  it("shows a quiet status without per-step command details when one agent works", () => {
    expect(liveStatus({ ...sampleProjection(), requests: [] })).toEqual({
      threadId: ids.working,
      needsYou: false,
      agent: "Fix the login form",
      state: "",
      detail: "Working on feature/login",
      badge: "Working",
      others: undefined,
      count: 1,
      url: agentLink({ threadId: ids.working }),
      actions: [{ target: `stop/${ids.working}`, label: "Stop", kind: "stop" }],
    });
  });

  it("puts an approval ahead of an older question", () => {
    const projection = withRequests(sampleProjection(), [
      { requestId: "q1", threadId: ids.working, kind: "user-input", payload: { question: "Which port?" } },
      ...(sampleProjection().requests ?? []),
    ]);
    const status = liveStatus(projection);
    expect(status).toMatchObject({
      threadId: ids.waiting,
      badge: "2 need you",
      others: "1 more needs you",
      count: 2,
    });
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
    expect(liveStatus(projection, ROOM)?.actions).toMatchObject([
      { target: expect.stringContaining("/c1/accept/"), label: "Approve", kind: "approve" },
      { target: `respond/${ids.working}/c1/decline`, label: "Reject", kind: "reject" },
    ]);
  });

  it("finds the refusal among ACP options", () => {
    const projection = withRequests(sampleProjection(), [
      {
        requestId: "a1",
        threadId: ids.waiting,
        kind: "approval",
        payload: {
          toolName: "Delete",
          kind: "delete",
          input: { path: "a.ts" },
          options: [
            { optionId: "always", name: "Always allow", kind: "allow_always" },
            { optionId: "once", name: "Allow once", kind: "allow_once" },
            { optionId: "no", name: "Reject", kind: "reject_once" },
          ],
        },
      },
    ]);
    // The agent's own words for them stay in the app.
    expect(liveStatus(projection, ROOM)?.actions).toMatchObject([
      { target: expect.stringContaining("/a1/once/"), label: "Approve", kind: "approve" },
      { target: `respond/${ids.waiting}/a1/no`, label: "Reject", kind: "reject" },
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

  it("leaves access that lasts the whole turn to the app", () => {
    expect(asking("codex", { permissions: { network: true } }).actions).toEqual(["Reject", "Open"]);
  });

  it("never offers Approve for a request with a line break, or one that says nothing", () => {
    expect(asking("claude-code", { toolName: "Bash", input: { command: "ls\nrm -rf ~" } }).actions).toEqual([
      "Reject",
      "Open",
    ]);
    expect(asking("codex", { reason: "Tidy up" }).actions).toEqual(["Reject", "Open"]);
    // Write access to a folder lasts, even beside a named change; without one the request says nothing.
    const fileChanges = [{ path: "/w/a", kind: { type: "delete" }, diff: "" }];
    expect(asking("codex", { itemId: "f", fileChanges }).actions).toEqual(["Approve", "Reject"]);
    expect(asking("codex", { itemId: "f", fileChanges, grantRoot: "/w" }).actions).toEqual(["Reject", "Open"]);
    expect(asking("codex", { itemId: "f", grantRoot: "/w" }).actions).toEqual(["Reject", "Open"]);
    const options = [{ optionId: "once", name: "Allow", kind: "allow_once" }];
    expect(asking("gemini", { toolName: "ls", input: {}, options }).actions).toEqual(["Open"]);
  });

  it("shows every part of a request it lets the person approve, hidden characters too", () => {
    expect(asking("codex", { command: "npm publish", cwd: "/work/app" })).toMatchObject({
      detail: "Run a command: npm publish · In /work/app",
      actions: ["Approve", "Reject"],
    });
    expect(asking("codex", { command: "ls \u202Ecod", cwd: "/w" }).detail).toBe(
      "Run a command: ls \\u{202e}cod · In /w",
    );
  });

  it("never offers Approve for text that is not plain ASCII, whose width and order cannot be counted on", () => {
    for (const name of ["\u05D0", "\u{1242B}", "caf\u00E9"])
      expect(asking("codex", { command: `cp ${name} b` }).actions).toEqual(["Reject", "Open"]);
  });

  it("keeps the label of a server's own command input", () => {
    expect(asking("claude-code", { toolName: "mcp__box__run", input: { command: "ls" } }).detail).toBe(
      "Use run (box): Command ls",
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
      "Reject and stop",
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
      others: "1 working",
      count: 2,
    });
  });

  it("lists the agents when several work, the newest first until it has shown one", () => {
    const base = { ...sampleProjection(), requests: [] };
    const projection = {
      ...base,
      threads: base.threads.map((thread) =>
        thread.threadId === ids.waiting
          ? { ...thread, status: "starting" as const, updatedAt: "2026-01-02T00:00:00Z" }
          : { ...thread, updatedAt: "2026-01-01T00:00:00Z" },
      ),
    };
    expect(liveStatus(projection)).toEqual({
      threadId: ids.waiting,
      needsYou: false,
      agent: "2 agents working",
      state: "",
      detail: "New chat",
      badge: "2 working",
      others: "Fix the login form",
      count: 2,
      url: CHATS_LINK,
      actions: [],
    });
    // Once shown, the order holds, so the list does not shuffle as the agents write.
    expect(liveStatus(projection, ROOM, ids.working)).toMatchObject({
      detail: "Fix the login form",
      others: "New chat",
    });
  });

  it("keeps a long list short, a name per line", () => {
    const base = { ...sampleProjection(), requests: [] };
    const [first] = base.threads;
    const working = (count: number) =>
      liveStatus({
        ...base,
        threads: Array.from({ length: count }, (_, index) => ({
          ...first,
          threadId: `t${index}`,
          name: index === 1 ? "A very long name that would run onto a second line" : `Chat ${index}`,
          status: "working",
          updatedAt: "2026-01-01T00:00:00Z",
        })) as RuntimeProjection["threads"],
      });
    expect(working(4)).toMatchObject({
      badge: "4 working",
      detail: "Chat 0",
      others: "A very long name that would run onto a\u2026\nChat 2\nChat 3",
    });
    expect(working(6)).toMatchObject({
      agent: "6 agents working",
      badge: "6 working",
      others: "A very long name that would run onto a\u2026\nChat 2\nand 3 more",
      count: 6,
    });
  });

  it("counts a helper with the chat it works for, and by itself once that chat is done", () => {
    const base = { ...sampleProjection(), requests: [] };
    const [first] = base.threads;
    const chats = (parent: string, asks: string[] = []) =>
      liveStatus({
        ...base,
        threads: [
          { ...first, threadId: "chat", name: "Chat", status: parent },
          { ...first, threadId: "helper", name: "Helper", status: "working", startedBy: "chat" },
          { ...first, threadId: "inner", name: "Inner", status: "working", startedBy: "helper" },
        ] as RuntimeProjection["threads"],
        requests: asks.map((threadId) => ({
          requestId: `ask ${threadId}`,
          threadId,
          kind: "approval",
          payload: {},
        })) as unknown as RuntimeProjection["requests"],
      });
    expect(chats("working")).toMatchObject({ agent: "Chat", badge: "Working", count: 1 });
    expect(chats("idle")).toMatchObject({ badge: "2 working", detail: "Helper", others: "Inner" });
    // A chat and its own helper asking at once is one chat to open.
    expect(chats("waiting", ["helper"])).toMatchObject({ agent: "Helper", badge: "Needs you", others: undefined });
    expect(chats("working", ["helper"])).toMatchObject({ agent: "Helper", others: "1 working", count: 2 });
  });

  it("keeps the agent it shows while that one works, whichever moved last", () => {
    const base = { ...sampleProjection(), requests: [] };
    const both = (status: "working" | "idle") => ({
      ...base,
      threads: base.threads.map((thread) =>
        thread.threadId === ids.waiting
          ? { ...thread, status: "working" as const, updatedAt: "2026-01-02T00:00:00Z" }
          : thread.threadId === ids.working
            ? { ...thread, status, updatedAt: "2026-01-01T00:00:00Z" }
            : thread,
      ),
    });
    expect(liveStatus(both("working"), ROOM)?.threadId).toBe(ids.waiting);
    expect(liveStatus(both("working"), ROOM, ids.working)?.threadId).toBe(ids.working);
    expect(liveStatus(both("idle"), ROOM, ids.working)?.threadId).toBe(ids.waiting);
    // Someone who needs you still comes first.
    expect(liveStatus(sampleProjection(), ROOM, ids.working)?.threadId).toBe(ids.waiting);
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
    expect(liveCommand(sampleProjection(), `respond/${ids.waiting}/r1/reject`)).toEqual({
      type: "thread.respond",
      threadId: ids.waiting,
      requestId: "r1",
      decision: { approved: false },
    });
  });

  it("drops an answer to a request that is already gone", () => {
    expect(liveCommand({ ...sampleProjection(), requests: [] }, `respond/${ids.waiting}/r1/reject`)).toBeUndefined();
    expect(liveCommand(sampleProjection(), `respond/${ids.waiting}/r1/missing`)).toBeUndefined();
  });

  it("sends an answer only to the agent it was for, and an approval only for the text that was read", () => {
    const now = asking("claude-code", { toolName: "Bash", input: { command: "pnpm test" } }).projection;
    const [approve, reject] = liveStatus(now, ROOM)?.actions ?? [];
    expect(liveCommand(now, approve?.target ?? "", ROOM)).toMatchObject({ decision: { approved: true } });
    expect(liveCommand(now, `respond/${ids.waiting}/a1/session`, ROOM)).toBeUndefined();

    // The same request id now stands for another command, one that fits just as well.
    const changed = asking("claude-code", { toolName: "Bash", input: { command: "rm -rf ~" } }).projection;
    expect(liveCommand(changed, approve?.target ?? "", ROOM)).toBeUndefined();
    expect(liveCommand(changed, reject?.target ?? "", ROOM)).toMatchObject({ decision: { approved: false } });

    // Or belongs to another agent.
    const moved = withRequests(now, [{ ...now.requests?.[0], threadId: ids.working }]);
    expect(liveCommand(moved, approve?.target ?? "", ROOM)).toBeUndefined();
    expect(liveCommand(moved, reject?.target ?? "", ROOM)).toBeUndefined();
  });

  it("names the agent of a button, to open it when the press is refused", () => {
    expect(liveThread(`respond/${ids.waiting}/r1/reject`)).toBe(ids.waiting);
    expect(liveThread(`stop/${ids.working}`)).toBe(ids.working);
    expect(liveThread("__expo_widgets_target_0")).toBeUndefined();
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
  it("round-trips the agent id, and the page of a buddy", () => {
    const threadId = ids.working;
    expect(agentLink({ threadId })).toBe(`zli-remote://agent/${threadId}`);
    expect(agentFromLink(agentLink({ threadId }))).toEqual({ threadId });
    expect(agentFromLink(agentLink({ threadId, page: "group:g1" }))).toEqual({ threadId, page: "group:g1" });
  });

  it("ignores other links", () => {
    expect(agentFromLink("zli-remote://settings")).toBeUndefined();
    expect(agentFromLink("https://example.com/agent/1")).toBeUndefined();
    expect(agentFromLink(null)).toBeUndefined();
  });
});

describe("targetOfData", () => {
  it("reads the agent, a buddy's page or another machine's chat from a notification", () => {
    expect(targetOfData({ threadId: "t1" })).toEqual({ threadId: "t1" });
    expect(targetOfData({ threadId: "t1", page: "pip" })).toEqual({ threadId: "t1", page: "pip" });
    expect(targetOfData({ threadId: "t1", machineId: "m1", machineName: "Load test box" })).toEqual({
      threadId: "t1",
      machine: { id: "m1", name: "Load test box" },
    });
    expect(targetOfData({ page: "pip" })).toBeUndefined();
    expect(targetOfData(null)).toBeUndefined();
  });
});
