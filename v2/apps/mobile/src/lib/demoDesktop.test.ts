import { webCryptoRandomBytes } from "@zli-v2/remote-protocol";
import { describe, expect, it, vi } from "vitest";

import {
  changeTotals,
  commitChanges,
  commitPlan,
  parseDiff,
  readBranches,
  readFileDiff,
  refreshChanges,
  reviewFor,
  totalsLabel,
} from "./changes.js";
import { demoPairing, openDemoSession } from "./demoDesktop.js";
import { ids } from "./fixtures.js";
import { RemoteLink } from "./link.js";
import { liveStatus } from "./liveStatus.js";
import { StoredPairing } from "./pairingRecord.js";
import { endSideChat, sideChatOf, startSideChat } from "./sideChat.js";
import { threadMessages } from "./views.js";

function demoLink(): RemoteLink {
  return new RemoteLink({
    pairing: demoPairing,
    random: webCryptoRandomBytes,
    createSocket: () => {
      throw new Error("not used");
    },
    newId: () => crypto.randomUUID(),
    openSession: openDemoSession,
  });
}

async function until(check: () => boolean): Promise<void> {
  for (let index = 0; index < 200 && !check(); index += 1) await new Promise((resolve) => setTimeout(resolve, 1));
  expect(check()).toBe(true);
}

describe("demo desktop", () => {
  it("has a pairing the app accepts", () => {
    expect(StoredPairing.parse(demoPairing)).toEqual(demoPairing);
  });

  it("goes online through the real link with the named sample agents", async () => {
    const link = demoLink();
    link.start();
    await until(() => link.getSnapshot().state.kind === "online" && link.getSnapshot().projection !== undefined);
    const names = link.getSnapshot().projection?.threads.map((thread) => thread.name);
    expect(names).toEqual([
      "Fix the login form",
      "Clean the build output",
      "Update the README",
      "Write the login tests",
      "Review the new tests",
    ]);
    expect(liveStatus(link.getSnapshot().projection)).toMatchObject({
      agent: "Clean the build output",
      state: "Asks to continue",
    });
    link.pause();
    await link.settled();
  });

  it("plays out an answer and a stop, so the live status moves on", async () => {
    const link = demoLink();
    link.start();
    await until(() => link.getSnapshot().state.kind === "online");
    await link.command({ type: "thread.respond", threadId: ids.waiting, requestId: "r1", decision: {} });
    await until(() => (link.getSnapshot().projection?.requests ?? []).length === 0);
    expect(liveStatus(link.getSnapshot().projection)).toMatchObject({ agent: "Fix the login form", state: "Working" });

    await link.command({ type: "thread.stop", threadId: ids.working });
    // The agent it started works on by itself.
    await until(() => liveStatus(link.getSnapshot().projection)?.agent === "Write the login tests");
    await link.command({ type: "thread.stop", threadId: "9a000000-0000-4000-8000-000000000001" });
    await until(() => liveStatus(link.getSnapshot().projection) === undefined);
    link.pause();
    await link.settled();
  });

  it("answers terminal reads with sample output", async () => {
    const link = demoLink();
    link.start();
    await until(() => link.getSnapshot().state.kind === "online");
    const response = await link.command({ type: "terminal.read", terminalId: ids.shell, maxBytes: 1024 });
    expect(response).toMatchObject({ accepted: true, result: { terminalId: ids.shell, truncated: false } });
    link.pause();
    await link.settled();
  });

  it("lists the feature worktree's changes, reads their diffs, and commits and pushes them", async () => {
    const link = demoLink();
    link.start();
    await until(() => link.getSnapshot().state.kind === "online");
    const review = reviewFor(link.getSnapshot().projection, ids.feature);
    expect(review?.files.map((file) => file.path)).toEqual([
      "src/auth/LoginForm.tsx",
      "src/auth/session.ts",
      "src/auth/LoginForm.test.tsx",
    ]);
    expect(totalsLabel(changeTotals(review?.files ?? []))).toBe("+26 −10 in 3 files");

    expect(await refreshChanges(link, ids.feature, 1_000)).toEqual({ ok: true });
    const diff = await readFileDiff(link, ids.feature, "src/auth/session.ts");
    expect(diff.ok && parseDiff(diff.diff.patch).lines.filter((line) => line.kind === "add")).toHaveLength(2);

    const branches = await readBranches(link, ids.feature);
    const plan = commitPlan(reviewFor(link.getSnapshot().projection, ids.feature), branches);
    expect(plan).toEqual({ kind: "commit", push: true, staged: false });
    expect(
      await commitChanges(link, { worktreeId: ids.feature, message: "Submit the login form once", push: true }, 1_000),
    ).toEqual({
      ok: true,
      notice: "Committed and pushed feature/login to origin.",
    });
    expect(reviewFor(link.getSnapshot().projection, ids.feature)?.files).toEqual([]);
    link.pause();
    await link.settled();
  });

  it("moves a chat to another agent and carries the held message along", async () => {
    const link = demoLink();
    link.start();
    await until(() => link.getSnapshot().switches !== undefined);
    const change = { threadId: ids.working, provider: "claude-code" as const, label: "Claude Code" };
    expect(await link.switchAgent({ action: "set", change })).toEqual({});
    await link.switchAgent({ action: "hold", threadId: ids.working, message: { text: "Then add tests" } });
    await until(() => link.getSnapshot().switches?.[0]?.held.length === 1);
    await link.switchAgent({ action: "now", threadId: ids.working });
    await until(() => link.getSnapshot().switches?.length === 0);
    const projection = link.getSnapshot().projection;
    const next = projection?.threads.find((thread) => thread.continues === ids.working);
    expect(next?.provider).toBe("claude-code");
    // The message queued for the old agent goes first, and the held one waits behind it.
    const sent = projection?.messages?.filter((message) => message.threadId === next?.threadId);
    const queued = projection?.queuedMessages?.filter((message) => message.threadId === next?.threadId);
    expect([...(sent ?? []), ...(queued ?? [])].map((message) => message.text)).toEqual([
      "Then open a pull request and ask Rex to review it.",
      "Then add tests",
    ]);
    link.pause();
    await link.settled();
  });

  it("gives a chat to the Primary, takes it back, and stops them all", async () => {
    const link = demoLink();
    link.start();
    await until(() => link.getSnapshot().projection !== undefined);
    const managed = () => link.getSnapshot().projection?.managed ?? [];
    await link.command({ type: "buddies.manage.set", threadId: ids.working, goal: "Ready for review" });
    await until(() => managed().length === 1);
    expect(managed()[0]).toMatchObject({ goal: "Ready for review" });
    await link.command({ type: "buddies.manage.remove", threadId: ids.working });
    await until(() => managed().length === 0);
    await link.command({ type: "buddies.manage.set", threadId: ids.working });
    await until(() => managed().length === 1);
    await link.command({ type: "buddies.manage.stop" });
    await until(() => managed().length === 0);
    link.pause();
    await link.settled();
  });

  it("offers Push after a commit that was not pushed", async () => {
    const link = demoLink();
    link.start();
    await until(() => link.getSnapshot().state.kind === "online");
    await commitChanges(link, { worktreeId: ids.feature, message: "Submit the login form once", push: false }, 1_000);
    const plan = commitPlan(
      reviewFor(link.getSnapshot().projection, ids.feature),
      await readBranches(link, ids.feature),
    );
    expect(plan.kind).toBe("push");
    link.pause();
    await link.settled();
  });

  it("answers a side question, sends a queued message now, and ends the side chat", async () => {
    const link = demoLink();
    link.start();
    await until(() => link.getSnapshot().projection !== undefined);
    const projection = () => {
      const now = link.getSnapshot().projection;
      if (!now) throw new Error("no projection");
      return now;
    };
    const main = projection().threads.find((thread) => thread.threadId === ids.working);
    if (!main) throw new Error("no chat");
    const question = { text: "Why twice?", permissionMode: "read-only" as const, attachments: [], steer: false };
    expect(await startSideChat(link, { main, name: "Login", question }, () => crypto.randomUUID())).toMatchObject({
      ok: true,
    });
    const side = () => sideChatOf(projection(), ids.working);
    await until(() => side()?.status === "working");
    await vi.waitFor(
      () => expect(threadMessages(projection(), side()?.threadId ?? "").at(-1)?.role).toBe("assistant"),
      {
        timeout: 5_000,
      },
    );

    const queueId = projection().queuedMessages?.[0]?.queueId;
    await link.command({ type: "thread.steer", threadId: ids.working, queueId });
    await until(() => projection().queuedMessages?.length === 0);
    expect(threadMessages(projection(), ids.working).at(-1)).toMatchObject({ messageId: queueId, steered: true });

    const open = side();
    if (!open) throw new Error("no side chat");
    expect(await endSideChat(link, open)).toMatchObject({ ok: true });
    await until(() => side() === undefined);
    link.pause();
    await link.settled();
  });
});
