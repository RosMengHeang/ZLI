import { RuntimeProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { ids, sampleProjection } from "./fixtures.js";
import { subAgentsLabel, subAgentsOf, withSubAgents } from "./subAgents.js";
import { transcript } from "./transcript.js";
import { projectSections } from "./views.js";

const helper = "9a000000-0000-4000-8000-000000000001";
const nested = "9a000000-0000-4000-8000-000000000002";
const side = "9a000000-0000-4000-8000-000000000003";

function withThreads(...extra: Record<string, unknown>[]): RuntimeProjection {
  const base = sampleProjection();
  return RuntimeProjection.parse({
    ...base,
    threads: [
      ...base.threads,
      ...extra.map((thread) => ({
        worktreeId: ids.feature,
        provider: "claude-code",
        status: "working",
        capabilities: {},
        ...thread,
      })),
    ],
  });
}

describe("sub-agents on the phone", () => {
  it("lists a helper and the one it started under it, and not a side chat or another chat's", () => {
    const projection = withThreads(
      { threadId: nested, startedBy: helper, name: "Review", status: "idle" },
      { threadId: helper, startedBy: ids.working, name: "Tests" },
      { threadId: side, forkOf: ids.working },
    );
    expect(subAgentsOf(projection, ids.working).map((agent) => [agent.name, agent.depth])).toEqual([
      ["Tests", 0],
      ["Review", 1],
    ]);
    expect(subAgentsOf(projection, ids.waiting)).toEqual([]);
  });

  it("says which ones need the person and which work", () => {
    const projection = withThreads(
      { threadId: helper, startedBy: ids.working, status: "waiting" },
      { threadId: nested, startedBy: ids.working },
    );
    expect(subAgentsLabel(subAgentsOf(projection, ids.working))).toBe("2 sub-agents, 1 needs you, 1 working");
  });

  it("puts the agents after the reply to the prompt that led to them", () => {
    const projection = withThreads({ threadId: helper, startedBy: ids.working, originPromptId: "p1" });
    const said = (messageId: string, role: "user" | "assistant") => ({
      messageId,
      threadId: projection.threads[0]?.threadId ?? (undefined as never),
      role,
      text: messageId,
    });
    const items = transcript([said("p1", "user"), said("r1", "assistant"), said("p2", "user")], []);
    const kinds = withSubAgents(items, subAgentsOf(projection, ids.working)).map((item) => item.key);
    expect(kinds).toEqual(["p1", "r1", "agents:p1", "p2"]);
  });

  it("keeps helpers and side chats off the list, and counts the helpers on their chat", () => {
    const projection = withThreads(
      { threadId: helper, startedBy: ids.working },
      { threadId: nested, startedBy: helper },
      { threadId: side, forkOf: ids.working },
    );
    const rows = projectSections(projection)[0]?.worktrees[0]?.agents ?? [];
    expect(rows.map((row) => [row.thread.threadId, row.helpers])).toEqual([
      [ids.waiting, 0],
      [ids.working, 2],
    ]);
  });

  it("lists a helper again once the chat that started it has stopped", () => {
    const projection = withThreads({ threadId: helper, startedBy: ids.stopped });
    const rows = projectSections(projection)[0]?.worktrees[0]?.agents ?? [];
    expect(rows.map((row) => row.thread.threadId)).toContain(helper);
  });
});
