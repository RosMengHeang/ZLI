import { webCryptoRandomBytes } from "@zli-v2/remote-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";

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
  afterEach(() => {
    vi.useRealTimers();
  });

  it("has a pairing the app accepts", () => {
    expect(StoredPairing.parse(demoPairing)).toEqual(demoPairing);
  });

  it("goes online through the real link with the named sample agents", async () => {
    const link = demoLink();
    link.start();
    await until(() => link.getSnapshot().state.kind === "online" && link.getSnapshot().projection !== undefined);
    const names = link.getSnapshot().projection?.threads.map((thread) => thread.name ?? thread.chatTitle);
    expect(names).toEqual([
      "Fix the login form",
      "Clean the build output",
      "Update the README",
      "Write the login tests",
      "Review the new tests",
      "Pricing page layout",
      "Plan the settings search",
      "Write the changelog",
      "Run 1",
      "Run 2",
      "Run 3",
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
    await until(() => liveStatus(link.getSnapshot().projection)?.agent === "Pricing page layout");
    const asked = link.getSnapshot().projection?.requests?.[0];
    await link.command({
      type: "thread.user-input",
      threadId: asked?.threadId ?? "",
      requestId: "r2",
      answers: { layout: "Toggle" },
    });
    await until(() => (link.getSnapshot().projection?.requests ?? []).length === 0);
    expect(liveStatus(link.getSnapshot().projection)).toMatchObject({
      badge: "2 working",
      detail: "Fix the login form",
      others: "Pricing page layout",
    });

    await link.command({ type: "thread.stop", threadId: ids.working });
    // The agent it started works on by itself.
    await until(() => {
      const status = liveStatus(link.getSnapshot().projection);
      return status?.count === 2 && [status.detail, status.others].includes("Write the login tests");
    });
    await link.command({ type: "thread.stop", threadId: "9a000000-0000-4000-8000-000000000001" });
    // The chat that got its answer went back to work.
    await until(() => liveStatus(link.getSnapshot().projection)?.agent === "Pricing page layout");
    await link.command({ type: "thread.stop", threadId: asked?.threadId ?? "" });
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
    // The demo takes a few real seconds to reply.
    vi.useFakeTimers({ shouldAdvanceTime: true });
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
    await vi.advanceTimersByTimeAsync(2_500);
    expect(threadMessages(projection(), side()?.threadId ?? "").at(-1)?.role).toBe("assistant");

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

  it("lists one other computer with two chats, and opens one of them", async () => {
    const link = demoLink();
    link.start();
    await until(() => link.getSnapshot().state.kind === "online");
    await until(() => link.getMachines() !== undefined);
    const [listed] = link.getMachines() ?? [];
    if (!listed) throw new Error("The demo desktop lists no other computer.");
    expect(listed).toMatchObject({ name: "Laptop upstairs", state: "connected" });
    const [dark, notes] = listed.chats;
    if (!dark || !notes) throw new Error("The other computer lists no chats.");
    expect([dark.title, dark.needsYou]).toEqual(["Add the dark theme", false]);
    expect([notes.title, notes.needsYou]).toEqual(["Draft the release notes", true]);

    const elsewhere = new RemoteLink({
      pairing: demoPairing,
      machineId: listed.id,
      random: webCryptoRandomBytes,
      createSocket: () => {
        throw new Error("not used");
      },
      newId: () => crypto.randomUUID(),
      openSession: openDemoSession,
    });
    elsewhere.start();
    await until(
      () => elsewhere.getSnapshot().state.kind === "online" && elsewhere.getSnapshot().projection !== undefined,
    );
    expect(elsewhere.getSnapshot().projection?.threads.map((thread) => thread.name)).toEqual([
      "Add the dark theme",
      "Draft the release notes",
    ]);
    // The machine connection keeps the pairing it was handed, and follows none of the desktop's own lists.
    expect(elsewhere.getSnapshot().pairing).toEqual(demoPairing);

    await elsewhere.command({
      type: "thread.queue",
      threadId: notes.threadId,
      // The demo makes the queue id the turn id, so it has to be a UUID.
      queueId: "aa000000-0000-4000-8000-000000000005",
      text: "Publish it.",
    });
    await until(
      () =>
        elsewhere.getSnapshot().projection?.threads.find((thread) => thread.threadId === notes.threadId)?.status ===
        "working",
    );
    const requestId = elsewhere.getSnapshot().projection?.requests?.[0]?.requestId;
    if (!requestId) throw new Error("The machine chat asks for nothing.");
    await elsewhere.command({ type: "thread.respond", threadId: notes.threadId, requestId, decision: {} });
    await until(() => (elsewhere.getSnapshot().projection?.requests ?? []).length === 0);

    elsewhere.pause();
    await elsewhere.settled();
    link.pause();
    await link.settled();
  });

  it("shows one finished set of best-of runs under their chat and keeps one of them", async () => {
    const link = demoLink();
    link.start();
    await until(() => link.getSnapshot().state.kind === "online" && link.getSnapshot().runs !== undefined);
    expect(link.getSnapshot().capabilities).toMatchObject({ runs: true, scratch: true });
    const [seeded] = link.getSnapshot().runs ?? [];
    expect(seeded).toMatchObject({ sourceThreadId: ids.working, label: "feature/login" });
    expect(seeded?.runs.map((run) => run.state)).toEqual(["done", "done", "failed"]);
    expect(seeded?.runs.map((run) => run.number)).toEqual([1, 2, 3]);
    expect(seeded?.runs[0]).toMatchObject({
      provider: "claude-code",
      modelLabel: "Opus 5.5",
      branch: "feature/login-run1",
    });

    const threads = () => link.getSnapshot().projection?.threads.length ?? 0;
    const before = threads();
    const kept = seeded?.runs[0];
    expect(await link.keepRun(seeded?.groupId ?? "", kept?.threadId ?? "")).toEqual({});
    await until(() => (link.getSnapshot().runs ?? []).length === 0);
    // The kept run stays a chat; the other two go with their worktrees.
    expect(threads()).toBe(before - 2);
    expect(link.getSnapshot().projection?.threads.some((thread) => thread.threadId === kept?.threadId)).toBe(true);
    link.pause();
    await link.settled();
  });

  it("starts the runs a phone asked for, and keeps the first one that finishes", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const link = demoLink();
    link.start();
    await until(() => link.getSnapshot().state.kind === "online");
    expect(
      await link.startRuns(ids.waiting, "Fix it three ways", [
        { provider: "codex" },
        { provider: "codex" },
        { provider: "codex" },
      ]),
    ).toEqual({});
    await until(() => (link.getSnapshot().runs ?? []).length === 2);
    const groupId = (link.getSnapshot().runs ?? []).find((entry) => entry.sourceThreadId === ids.waiting)?.groupId;
    const group = () => (link.getSnapshot().runs ?? []).find((entry) => entry.groupId === groupId);
    expect(group()?.runs.every((run) => run.state === "running")).toBe(true);

    // The runs finish one after another, so the phone can watch them come in.
    await vi.advanceTimersByTimeAsync(2_600);
    expect(group()?.runs[0]).toMatchObject({
      state: "done",
      durationMs: 2_500,
      files: 1,
      additions: 8,
      checks: { passed: 1, failed: 0 },
    });
    expect(group()?.runs[1]?.state).toBe("running");
    // A run that is still working cannot be kept; the finished one can.
    await expect(link.keepRun(groupId ?? "", group()?.runs[1]?.threadId ?? "")).resolves.toMatchObject({
      error: expect.stringContaining("still working"),
    });
    expect(await link.keepRun(groupId ?? "", group()?.runs[0]?.threadId ?? "")).toEqual({});
    await until(() => (link.getSnapshot().runs ?? []).length === 1);
    link.pause();
    await link.settled();
  });

  it("adds the folder for chats without a project when a phone asks", async () => {
    const link = demoLink();
    link.start();
    await until(() => link.getSnapshot().state.kind === "online");
    const projectId = "0d3c1f8a-6b1e-4a35-9c2f-4f6e2c1a9b99";
    expect(await link.ensureScratch()).toEqual({ projectId });
    await until(() =>
      (link.getSnapshot().projection?.projects ?? []).some(
        (project) => project.projectId === projectId && project.name === "Scratch",
      ),
    );
    expect(link.getSnapshot().projection?.worktrees.some((worktree) => worktree.projectId === projectId)).toBe(true);
    // Asking again answers with the same project, without another folder.
    expect(await link.ensureScratch()).toEqual({ projectId });
    link.pause();
    await link.settled();
  });

  it("moves a chat to the access its message asks for, as approving a plan does", async () => {
    const link = demoLink();
    link.start();
    await until(() => link.getSnapshot().state.kind === "online");
    const planned = () =>
      link.getSnapshot().projection?.threads.find((thread) => thread.chatTitle === "Plan the settings search");
    expect(planned()?.permissionMode).toBe("read-only");
    await link.command({
      type: "thread.queue",
      threadId: planned()?.threadId ?? "",
      queueId: crypto.randomUUID(),
      text: "Go ahead with the plan.",
      permissionMode: "full-access",
    });
    await until(() => planned()?.permissionMode === "full-access");
    link.pause();
    await link.settled();
  });
});
