import { type RuntimeProjection, SECRET_CARD_PREFIX } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { createSecretActions } from "./secretActions.js";

const project = { projectId: "p1", name: "web", path: "/web" } as RuntimeProjection["projects"][number];

const REF = `STRIPE_API_KEY:${"a".repeat(22)}`;

function host(
  list: unknown = { secrets: [] },
  requests: unknown[] = [],
  threadId: string | undefined = "t2",
  others = true,
) {
  const sent: Record<string, unknown>[] = [];
  const state = {
    projects: [project],
    threads: [
      { threadId: "t1", worktreeId: "w1", status: "working", updatedAt: "2026-01-02" },
      { threadId: "t2", worktreeId: "w1", status: "working", updatedAt: "2026-01-01" },
    ].slice(others ? 0 : 1),
    requests,
  } as unknown as RuntimeProjection;
  const actions = createSecretActions({
    projection: () => state,
    caller: () => ({ worktreeId: "w1", project, threadId: threadId || undefined }),
    run: async (command) => {
      sent.push(command);
      return command.type === "secrets.list" ? list : command.type === "secrets.ref" ? { ref: REF } : {};
    },
    newId: () => "id",
  });
  return { actions, sent };
}

const ask = { name: "STRIPE_API_KEY", reason: "To test the webhook" };
const saved = { secretId: "s", projectId: "p1", name: "STRIPE_API_KEY", savedAt: "2026-01-01" };

describe("secret actions", () => {
  it("puts the card in the chat that asked, not the newest one in the folder", async () => {
    const { actions, sent } = host();
    expect(await actions.secretrequest({ ...ask, env_file: ".env.local" })).toMatchObject({ asked: true });
    expect(sent.at(-1)).toEqual({
      type: "thread.request",
      request: {
        requestId: `${SECRET_CARD_PREFIX}id`,
        threadId: "t2",
        kind: "user-input",
        payload: { title: "Needs a secret: STRIPE_API_KEY", secret: { ...ask, envFile: ".env.local" } },
      },
    });
  });

  it("does not ask again for a saved secret unless it is to be replaced", async () => {
    const { actions, sent } = host({ secrets: [saved] });
    expect(await actions.secretrequest(ask)).toMatchObject({ saved: true, note: expect.stringContaining(REF) });
    expect(sent.map((command) => command.type)).toEqual(["secrets.list", "secrets.ref"]);
    expect(await actions.secretrequest({ ...ask, replace: true })).toMatchObject({ asked: true });
  });

  it("never gives the code to a caller that could not prove its chat", async () => {
    const { actions, sent } = host({ secrets: [saved] }, [], "", false);
    expect(JSON.stringify(await actions.secretrequest(ask))).not.toContain(REF);
    expect(sent.map((command) => command.type)).toEqual(["secrets.list", "thread.request"]);
  });

  it("does not guess which of several chats asks", async () => {
    const { actions, sent } = host({ secrets: [] }, [], "");
    await expect(actions.secretrequest(ask)).rejects.toThrow("can't tell which one asks");
    expect(sent.map((command) => command.type)).toEqual(["secrets.list"]);
  });

  it("reads a secret only for the project the command runs in", async () => {
    const { actions, sent } = host();
    await expect(actions.secretread({ refs: [REF], projectId: "p2" })).rejects.toThrow();
    expect(sent).toEqual([{ type: "secrets.read", projectId: "p1", refs: [REF] }]);
  });

  it("refuses a link that could show one website and open another", async () => {
    const { actions } = host();
    for (const url of [
      "https://evil.example/@github.com",
      "https://github.com@evil.example",
      "https://evil.example\\@github.com",
    ])
      await expect(actions.secretrequest({ ...ask, url }), url).rejects.toThrow("link");
    await expect(actions.secretrequest({ ...ask, url: "https://github.com/settings/tokens" })).resolves.toMatchObject({
      asked: true,
    });
  });

  it("does not stack a second card for the same secret", async () => {
    const { actions, sent } = host({ secrets: [] }, [
      { requestId: `${SECRET_CARD_PREFIX}1`, threadId: "t2", payload: { secret: ask } },
    ]);
    expect(await actions.secretrequest(ask)).toMatchObject({ asked: true });
    expect(sent).toHaveLength(1);
  });

  it("refuses when nothing can be saved, and refuses unsafe names, links and files", async () => {
    await expect(host({ secrets: [], problem: "No keychain." }).actions.secretrequest(ask)).rejects.toThrow(
      "No keychain.",
    );
    const { actions } = host();
    for (const bad of [
      { name: "PATH" },
      { name: "NODE_OPTIONS" },
      { name: "a-b" },
      { url: "http://example.com" },
      { url: "javascript:alert(1)" },
      { env_file: "../.env" },
      { env_file: "/etc/.env" },
      { env_file: "C:/x/.env" },
      { env_file: "src/config.ts" },
    ])
      await expect(actions.secretrequest({ ...ask, ...bad }), JSON.stringify(bad)).rejects.toThrow();
  });
});
