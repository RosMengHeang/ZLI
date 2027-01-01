import { createHash } from "node:crypto";
import {
  appendFile,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EnvironmentId,
  type MoveAgentChoice,
  type MoveCommand,
  MoveFolderSource,
  type MovePackageInfo,
  type MoveSource,
  type MoveStatus,
  type MoveTarget,
  type RuntimeCommand,
  ThreadId,
  WorktreeId,
} from "@zli-v2/contracts";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Database } from "../db/Database.js";
import { GitProcess, GitProcessError } from "../git/GitProcess.js";
import { Engine } from "../orchestration/Engine.js";
import { repositoryTemplate } from "../testing/repositoryTemplate.js";
import { findSession } from "./agentSessions.js";
import { freeBranch, MoveService } from "./MoveService.js";

// Each test moves real repositories. One that times out goes on writing into the next test's folders.
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

const git = new GitProcess({ maxOutputBytes: 64 * 1024 * 1024 });
const run = async (cwd: string, ...args: string[]) => (await git.run(args, { cwd })).stdout.trim();
const closing: Array<() => Promise<void> | void> = [];
const clear = async () => {
  for (const step of closing.splice(0).reverse()) await step();
};
afterEach(clear);
afterAll(clear);

const CHAT = ThreadId.parse("00000000-0000-4000-8000-0000000000a1");
const TREE = WorktreeId.parse("00000000-0000-4000-8000-0000000000b1");
const MOVE = "00000000-0000-4000-8000-0000000000c1";
const BACK = "00000000-0000-4000-8000-0000000000c2";
const agent = { provider: "codex", permissionMode: "full-access" } as const;

const LOGIN = "00000000-0000-4000-8000-0000000000d1";

function machine(root: string, name: string) {
  const database = new Database({ path: ":memory:" });
  closing.push(() => database.close());
  const engine = new Engine({
    database,
    environment: {
      environmentId: EnvironmentId.parse(crypto.randomUUID()),
      label: name,
      protocolVersion: 1,
      capabilities: {},
    },
  });
  const make = () =>
    new MoveService({
      engine,
      git,
      dir: join(root, name, "moves"),
      projectsDir: join(root, name, "projects"),
      attachmentsDir: join(root, name, "attachments"),
      agentHome: async (provider) => join(root, name, "home", provider),
      login: async () => ({ status: "signed-in", email: `me@${name}.invalid` }),
      logins: async () => [{ accountId: LOGIN as never, label: "Mine", email: `me@${name}.invalid`, default: true }],
    });
  let service = make();
  return {
    dir: join(root, name),
    moves: join(root, name, "moves"),
    home: (provider: string) => join(root, name, "home", provider),
    projection: () => engine.projection(),
    /** Every message of these agents, stored ones included. */
    history: async (threadIds: string[]) => (await engine.history({ threadIds, window: true })).messages,
    /** Leaves a chat's steps on disk, as the runtime does with one that has been quiet for a while. */
    park: (threadId: string) => engine.parkSteps(() => [threadId]),
    dispatch: (command: RuntimeCommand) =>
      engine.dispatchPromise({ protocolVersion: 1, commandId: crypto.randomUUID() as never, command }),
    /** A new process on the same data. */
    restart: () => {
      service = make();
    },
    call: <T = MoveStatus>(command: MoveCommand) => service.run(command) as Promise<T>,
  };
}
type Machine = ReturnType<typeof machine>;

let root: string;
let here: Machine;
let there: Machine;
let repo: string;

const committedRepository = repositoryTemplate(async (folder) => {
  await run(folder, "init", "-b", "main");
  await appendFile(
    join(folder, ".git", "config"),
    "[user]\n\temail = a@b.invalid\n\tname = a\n[core]\n\tautocrlf = false\n",
  );
  await writeFile(join(folder, "a.txt"), "one\n");
  await writeFile(join(folder, ".gitignore"), ".env\n");
  // Line endings then stay as written, whatever this computer's Git does by default.
  await writeFile(join(folder, ".gitattributes"), "* -text\n");
  await run(folder, "add", "--all");
  await run(folder, "commit", "-m", "base");
});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "zli-moves-"));
  closing.push(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  here = machine(root, "here");
  there = machine(root, "there");
  repo = join(here.dir, "app");
  await committedRepository(repo);
  // The index still describes the template's files: without this Git reports every one as changed.
  await run(repo, "update-index", "--refresh");
  await writeFile(join(repo, "a.txt"), "two\n");
  await writeFile(join(repo, ".env"), "SECRET=1\n");
  await here.dispatch({ type: "project.register", path: repo });
  const projectId = (await here.projection()).projects[0]?.projectId as never;
  await here.dispatch({
    type: "worktree.import",
    worktreeId: TREE,
    projectId,
    path: repo,
    branch: "main",
    kind: "checkout",
  });
  await here.dispatch({
    type: "thread.start",
    threadId: CHAT,
    worktreeId: TREE,
    provider: "claude-code",
    cwd: repo,
    permissionMode: "supervised",
  });
  await here.dispatch({ type: "thread.status", threadId: CHAT, status: "idle" });
  await say(here, CHAT, "m1", "user", "Fix the login");
  await say(here, CHAT, "m2", "assistant", "Done");
});

const say = (on: Machine, threadId: string, messageId: string, role: "user" | "assistant", text: string) =>
  on.dispatch({ type: "thread.message", message: { messageId, threadId: threadId as ThreadId, role, text } });

/** Everything up to the point where the other machine is ready to take over. */
async function deliver(from: Machine, to: Machine, threadId: string, moveId: string, files: string[] = []) {
  const source = await from.call<MoveSource>({ type: "machine.move.describe", threadId: threadId as ThreadId });
  expect(source.blockers).toEqual([]);
  const target = await to.call<MoveTarget>({
    type: "machine.move.probe",
    project: source.project,
    commits: source.commits,
  });
  const projectId = target.projects[0]?.projectId;
  await from.call({
    type: "machine.move.lock",
    moveId,
    threadId: threadId as ThreadId,
    machineId: "ssh:there",
    machineLabel: "There",
  });
  const info = await from.call<MovePackageInfo>({
    type: "machine.move.pack",
    moveId,
    files,
    memory: true,
    have: projectId ? (target.have[projectId] ?? []) : [],
  });
  await transfer(from, to, moveId, info);
  await to.call({ type: "machine.move.prepare", moveId, ...(projectId ? { projectId } : {}) });
  return info;
}

async function transfer(from: Machine, to: Machine, moveId: string, info: MovePackageInfo) {
  for (let offset = 0; offset < info.bytes; ) {
    const { data } = await from.call<{ data: string }>({ type: "machine.move.read", moveId, offset });
    const chunk = Buffer.from(data, "base64");
    // The desktop has several pieces on the way at once.
    const size = Math.ceil(chunk.byteLength / 4);
    const answers = await Promise.all(
      [0, 1, 2, 3].map((index) => {
        const piece = chunk.subarray(index * size, (index + 1) * size).toString("base64");
        return to.call({
          type: "machine.move.write",
          moveId,
          offset: offset + Math.min(index * size, chunk.byteLength),
          data: piece,
          package: info,
        });
      }),
    );
    offset = answers.at(-1)?.received ?? 0;
  }
}

async function move(
  from: Machine,
  to: Machine,
  threadId: string,
  moveId: string,
  files: string[] = [],
  next: MoveAgentChoice = agent,
) {
  await deliver(from, to, threadId, moveId, files);
  await from.call({ type: "machine.move.depart", moveId });
  return to.call({ type: "machine.move.activate", moveId, agent: next });
}

const live = async (on: Machine) =>
  (await on.projection()).threads.filter((thread) => !["stopped", "failed"].includes(thread.status) && !thread.move);

describe("moving a chat", () => {
  it("goes there with its files, works, and comes home", async () => {
    const arrived = await move(here, there, CHAT, MOVE);
    const away = await there.projection();
    const tree = away.worktrees.find((entry) => entry.worktreeId === arrived.worktreeId);
    if (!tree) throw new Error("no worktree");
    expect(await readFile(join(tree.path, "a.txt"), "utf8")).toBe("two\n");
    expect((away.messages ?? []).map((message) => message.text)).toEqual(["Fix the login", "Done"]);
    const next = away.threads.find((thread) => thread.threadId === arrived.threadId);
    expect(next).toMatchObject({ provider: "codex", continues: CHAT, permissionMode: "supervised" });
    // Ignored files stay unless they were picked, and the person's choice of nothing is kept.
    await expect(stat(join(tree.path, ".env"))).rejects.toThrow();
    expect(JSON.stringify(await say2(here, CHAT))).toContain("This chat is on There now");

    await there.dispatch({ type: "thread.status", threadId: arrived.threadId as ThreadId, status: "idle" });
    await say(there, arrived.threadId as string, "m3", "user", "And logout");
    await writeFile(join(tree.path, "b.txt"), "from there\n");
    await here.dispatch({ type: "thread.status", threadId: CHAT, status: "stopped" });
    await writeFile(join(tree.path, ".env"), "SECRET=1\n");
    await deliver(there, here, arrived.threadId as string, BACK, [".env"]);
    // The folder can take the work back, so no other copy of the project is written first.
    expect((await run(repo, "worktree", "list")).split("\n")).toHaveLength(1);
    await there.call({ type: "machine.move.depart", moveId: BACK });
    const back = await here.call({ type: "machine.move.activate", moveId: BACK, agent });
    const home = await here.projection();
    // The folder had not changed, so the work is back in it and no second copy was left behind.
    expect(back.worktreeId).toBe(TREE);
    expect(home.worktrees).toHaveLength(1);
    expect(await readFile(join(repo, "b.txt"), "utf8")).toBe("from there\n");
    expect((home.messages ?? []).map((message) => message.text)).toEqual(["Fix the login", "Done", "And logout"]);
    expect((await live(here)).map((thread) => thread.threadId)).toEqual([back.threadId]);
    expect(await live(there)).toEqual([]);
    expect(await run(repo, "for-each-ref", "refs/zli/moves")).toBe("");
  });

  it("makes a folder after all when the old one changes at the last moment", async () => {
    const arrived = await move(here, there, CHAT, MOVE);
    await there.dispatch({ type: "thread.status", threadId: arrived.threadId as ThreadId, status: "idle" });
    await here.dispatch({ type: "thread.status", threadId: CHAT, status: "stopped" });
    await deliver(there, here, arrived.threadId as string, BACK);
    await there.call({ type: "machine.move.depart", moveId: BACK });
    await writeFile(join(repo, "a.txt"), "mine\n");
    const back = await here.call({ type: "machine.move.activate", moveId: BACK, agent });
    const tree = (await here.projection()).worktrees.find((entry) => entry.worktreeId === back.worktreeId);
    expect(tree?.path).not.toBe(repo);
    expect(await readFile(join(repo, "a.txt"), "utf8")).toBe("mine\n");
    expect(await readFile(join(tree?.path ?? "", "a.txt"), "utf8")).toBe("two\n");
  });

  it("does not replace an ignored file here with a different one from there", async () => {
    const arrived = await move(here, there, CHAT, MOVE);
    const away = (await there.projection()).worktrees[0]?.path ?? "";
    await writeFile(join(away, ".env"), "SECRET=2\n");
    await there.dispatch({ type: "thread.status", threadId: arrived.threadId as ThreadId, status: "idle" });
    await here.dispatch({ type: "thread.status", threadId: CHAT, status: "stopped" });
    const back = await move(there, here, arrived.threadId as string, BACK, [".env"]);
    const tree = (await here.projection()).worktrees.find((entry) => entry.worktreeId === back.worktreeId);
    expect(await readFile(join(repo, ".env"), "utf8")).toBe("SECRET=1\n");
    expect(await readFile(join(tree?.path ?? "", ".env"), "utf8")).toBe("SECRET=2\n");
  });

  it("keeps both versions when the folder here changed meanwhile", async () => {
    const arrived = await move(here, there, CHAT, MOVE);
    await there.dispatch({ type: "thread.status", threadId: arrived.threadId as ThreadId, status: "idle" });
    await here.dispatch({ type: "thread.status", threadId: CHAT, status: "stopped" });
    await writeFile(join(repo, "a.txt"), "mine\n");
    const back = await move(there, here, arrived.threadId as string, BACK);
    const tree = (await here.projection()).worktrees.find((entry) => entry.worktreeId === back.worktreeId);
    expect(tree?.path).not.toBe(repo);
    expect(await readFile(join(repo, "a.txt"), "utf8")).toBe("mine\n");
    expect(await readFile(join(tree?.path ?? "", "a.txt"), "utf8")).toBe("two\n");
  });

  it("gives the same result when every step is repeated by a new process", async () => {
    const twice = (on: Machine): Machine => ({
      ...on,
      call: async <T>(command: MoveCommand) => {
        await on.call(command);
        on.restart();
        return on.call<T>(command);
      },
    });
    const arrived = await move(twice(here), twice(there), CHAT, MOVE, [".env"]);
    const away = await there.projection();
    expect(away.threads).toHaveLength(2);
    expect(away.messages).toHaveLength(2);
    expect(away.worktrees).toHaveLength(1);
    const path = away.worktrees[0]?.path ?? "";
    expect(await readFile(join(path, ".env"), "utf8")).toBe("SECRET=1\n");
    expect(arrived.stage).toBe("live");
    expect(await readdir(join(there.moves, MOVE))).toEqual(["state.json"]);
  });

  it("finds a branch name when the first ones are taken", async () => {
    const moved = `main-moved-${MOVE.slice(0, 6)}`;
    expect(await freeBranch(git, repo, "other", MOVE)).toBe("other");
    expect(await freeBranch(git, repo, "main", MOVE)).toBe(moved);
    await run(repo, "branch", moved);
    expect(await freeBranch(git, repo, "main", MOVE)).toBe(`${moved}-2`);
  });

  it("starts the folder early where the project is known, and removes it when the move is off", async () => {
    const clone = join(there.dir, "app");
    await mkdir(there.dir, { recursive: true });
    await run(root, "clone", "--quiet", repo, clone);
    await there.dispatch({ type: "project.register", path: clone });
    const projectId = (await there.projection()).projects[0]?.projectId as never;
    const commit = await run(clone, "rev-parse", "HEAD");
    const trees = async () => (await run(clone, "worktree", "list")).split("\n").length;
    const ready = (moveId: string) =>
      there.call({ type: "machine.move.ready", moveId, projectId, commit, branch: "main" });
    await ready(BACK);
    await there.call({ type: "machine.move.undo", moveId: BACK });
    expect(await trees()).toBe(1);

    // A restart forgets the early start; the folder is then made anew.
    await ready(BACK);
    await expect
      .poll(async () => (await run(clone, "worktree", "list", "--porcelain")).match(/\ndetached/gu))
      .toHaveLength(1);
    const list = await run(clone, "worktree", "list", "--porcelain");
    const early = /^worktree (.+)\nHEAD \w+\ndetached$/mu.exec(list)?.[1] ?? "";
    const lock = join(await run(early, "rev-parse", "--absolute-git-dir"), "index.lock");
    const exists = (path: string) =>
      stat(path).then(
        () => true,
        () => false,
      );
    // Its files are written once this one is there and Git has let go of the index.
    await expect.poll(async () => [await exists(join(early, "a.txt")), await exists(lock)]).toEqual([true, false]);
    there.restart();
    expect((await there.call({ type: "machine.move.undo", moveId: BACK })).stage).toBe("none");

    await ready(MOVE);
    await writeFile(join(repo, "new.txt"), "new\n");
    await rm(join(repo, "a.txt"));
    const arrived = await move(here, there, CHAT, MOVE);
    const path = (await there.projection()).worktrees.find((tree) => tree.worktreeId === arrived.worktreeId)?.path;
    expect((await readdir(path ?? "")).sort()).toEqual([".git", ".gitattributes", ".gitignore", "new.txt"]);
    expect(await run(path ?? "", "symbolic-ref", "--short", "HEAD")).toBe(arrived.branch);
    expect(await run(path ?? "", "status", "--porcelain")).toBe("D a.txt\n?? new.txt");
    expect(await trees()).toBe(2);
  });

  it("lists shared commits in the branch's order, whatever their dates", async () => {
    const dated = async (date: string) => {
      await git.run(["commit", "--quiet", "--allow-empty", "-m", date], {
        cwd: repo,
        env: { GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date },
      });
      return run(repo, "rev-parse", "HEAD");
    };
    const commits = [await dated("2030-01-01T00:00:00Z"), await dated("2010-01-01T00:00:00Z")].reverse();
    const { project } = await here.call<MoveSource>({ type: "machine.move.describe", threadId: CHAT });
    const { have } = await here.call<MoveTarget>({ type: "machine.move.probe", project, commits });
    expect(Object.values(have)).toEqual([commits]);
  });

  it("undoes a move before the handover, and leaves nothing there", async () => {
    await deliver(here, there, CHAT, MOVE);
    await there.call({ type: "machine.move.undo", moveId: MOVE });
    await here.call({ type: "machine.move.undo", moveId: MOVE });
    expect((await live(here)).map((thread) => thread.threadId)).toEqual([CHAT]);
    expect((await there.projection()).projects).toEqual([]);
    expect(await readdir(join(there.dir, "projects"))).toEqual([]);
  });

  it("does not hand over when files changed after they were packed", async () => {
    await deliver(here, there, CHAT, MOVE);
    await writeFile(join(repo, "late.txt"), "late\n");
    await expect(here.call({ type: "machine.move.depart", moveId: MOVE })).rejects.toThrow("Files changed here");
    expect((await here.call({ type: "machine.move.status", moveId: MOVE })).stage).toBe("locked");
  });

  it("lets a chat that left go on here only once the other machine has dropped it", async () => {
    await deliver(here, there, CHAT, MOVE);
    await here.call({ type: "machine.move.depart", moveId: MOVE });
    await expect(here.call({ type: "machine.move.undo", moveId: MOVE })).rejects.toThrow("There now");
    expect((await there.call({ type: "machine.move.undo", moveId: MOVE })).stage).toBe("none");
    await expect(there.call({ type: "machine.move.activate", moveId: MOVE, agent })).rejects.toThrow("not known here");
    await here.call({ type: "machine.move.undo", moveId: MOVE, destinationDropped: true });
    expect((await here.projection()).threads[0]?.move).toBeUndefined();
  });

  it("refuses a damaged package and keeps no part of it", async () => {
    const source = here.call<MoveSource>({ type: "machine.move.describe", threadId: CHAT });
    await source;
    await here.call({
      type: "machine.move.lock",
      moveId: MOVE,
      threadId: CHAT,
      machineId: "ssh:there",
      machineLabel: "There",
    });
    const info = await here.call<MovePackageInfo>({
      type: "machine.move.pack",
      moveId: MOVE,
      have: [],
      files: [],
      memory: true,
    });
    await transfer(here, there, MOVE, info);
    const path = join(there.moves, MOVE, "chat.zlimove");
    // The last byte flipped, so it is another one whatever it was.
    const bytes = await readFile(path);
    bytes[bytes.length - 1] = (bytes.at(-1) ?? 0) ^ 0xff;
    await writeFile(path, bytes);
    await expect(there.call({ type: "machine.move.prepare", moveId: MOVE })).rejects.toThrow("damaged");
    expect((await there.projection()).projects).toEqual([]);
  });

  it("holds a working chat until its turn ends, and lets what waited go on when it stays", async () => {
    await here.dispatch({ type: "thread.status", threadId: CHAT, status: "working" });
    const lock: MoveCommand = {
      type: "machine.move.lock",
      moveId: MOVE,
      threadId: CHAT,
      machineId: "ssh:there",
      machineLabel: "There",
    };
    expect((await here.call(lock)).stage).toBe("waiting");
    expect((await say2(here, CHAT)).status).toBe("accepted");
    await here.dispatch({ type: "thread.status", threadId: CHAT, status: "idle" });
    // The turn is over, and the waiting message did not start another one.
    await here.dispatch({ type: "thread.queue.flush", threadId: CHAT });
    expect((await here.projection()).queuedMessages).toHaveLength(1);
    expect((await here.call(lock)).stage).toBe("locked");
    expect(JSON.stringify(await here.dispatch({ type: "thread.send", threadId: CHAT, text: "no" }))).toContain(
      "moving to There",
    );
    await expect(
      here.call({ type: "machine.move.pack", moveId: MOVE, have: [], files: ["../../secret"], memory: true }),
    ).rejects.toThrow("not one of the files");
    await here.call({ type: "machine.move.undo", moveId: MOVE });
    await here.dispatch({ type: "thread.queue.flush", threadId: CHAT });
    expect((await here.projection()).queuedMessages).toEqual([]);
  });

  it("brings the agent's own session, under a new id and without the account", async () => {
    const id = await claudeSession(here);
    const arrived = await move(here, there, CHAT, MOVE, [], claude);
    const away = await there.projection();
    const next = away.threads.find((thread) => thread.threadId === arrived.threadId);
    const path = away.worktrees.find((tree) => tree.worktreeId === arrived.worktreeId)?.path ?? "";
    expect(next?.carries).toMatch(/^[0-9a-f-]{36}$/u);
    expect(next?.carries).not.toBe(id);
    const file = await findSession("claude-code", there.home("claude-code"), next?.carries ?? "");
    const text = await readFile(file ?? "", "utf8");
    expect(text).toContain("PELICAN");
    expect(text).not.toMatch(/acct-1|bypassPermissions|session-owner/u);
    for (const line of text.trim().split("\n"))
      expect(JSON.parse(line)).toMatchObject({ sessionId: next?.carries, cwd: await realpath(path) });
    // Before its first turn the agent has written nothing, and the memory still comes home with it.
    await there.dispatch({ type: "thread.status", threadId: arrived.threadId as ThreadId, status: "idle" });
    await here.dispatch({ type: "thread.status", threadId: CHAT, status: "stopped" });
    const back = await move(there, here, arrived.threadId as string, BACK, [], claude);
    const home = (await here.projection()).threads.find((thread) => thread.threadId === back.threadId);
    expect(await findSession("claude-code", here.home("claude-code"), home?.carries ?? "")).toBeDefined();
  });

  it("starts another agent on the picked login, without a session that is not its own", async () => {
    await claudeSession(here);
    const arrived = await move(here, there, CHAT, MOVE, [], { ...agent, accountId: LOGIN as never });
    const next = (await there.projection()).threads.find((thread) => thread.threadId === arrived.threadId);
    expect(next?.carries).toBeUndefined();
    expect(next?.accountId).toBe(LOGIN);
    await expect(stat(there.home("codex"))).rejects.toThrow();
  });

  it("brings attachments, shown images and parked steps, and stores them here", async () => {
    const picture = join(here.dir, "attachments", CHAT, "shot.png");
    const gone = join(here.dir, "attachments", CHAT, "gone.png");
    await mkdir(join(picture, ".."), { recursive: true });
    await writeFile(picture, PNG);
    const attachment = (path: string) => ({ name: "shot.png", mimeType: "image/png" as const, path });
    const shownAt = new Date().toISOString();
    for (const [messageId, path] of [
      ["m3", picture],
      ["m4", gone],
    ] as const)
      await here.dispatch({
        type: "thread.message",
        message: {
          messageId,
          threadId: CHAT,
          role: "assistant",
          text: "",
          attachments: [attachment(path)],
          visual: { kind: "image", caption: `Shot ${messageId}`, shownAt },
        },
      });
    const activity = {
      activityId: "s1",
      threadId: CHAT,
      turnId: "t1",
      kind: "command",
      title: "Run the tests",
    } as const;
    await here.dispatch({ type: "thread.activity", activity: { ...activity, status: "completed" } });
    // A chat that has been quiet for a while has its steps on disk only.
    expect(await here.park(CHAT)).toBe(1);
    expect((await here.projection()).activities).toEqual([]);
    await move(here, there, CHAT, MOVE);
    expect((await there.projection()).activities).toMatchObject([{ title: "Run the tests", status: "completed" }]);
    const [kept, lost] = ((await there.projection()).messages ?? []).slice(-2);
    const stored = kept?.attachments?.[0]?.path ?? "";
    expect(stored.startsWith(join(there.dir, "attachments", CHAT))).toBe(true);
    expect(await readFile(stored)).toEqual(PNG);
    expect(kept?.visual).toMatchObject({ kind: "image" });
    expect(lost).toMatchObject({ text: "Shot m4" });
    expect(lost?.visual).toBeUndefined();
  });

  it("sends a waiting message on with the chat, once, and with what it needs to know", async () => {
    await here.dispatch({ type: "thread.status", threadId: CHAT, status: "stopped" });
    await here.dispatch({ type: "thread.provider-session", threadId: CHAT, providerSessionId: "s1" });
    await here.dispatch({
      type: "thread.queue",
      threadId: CHAT,
      queueId: "q1",
      text: "Then ship it",
      permissionMode: "supervised",
    });
    // The person stops the agent before it takes the message.
    await here.dispatch({ type: "thread.status", threadId: CHAT, status: "stopped" });
    await deliver(here, there, CHAT, MOVE);
    await here.call({ type: "machine.move.depart", moveId: MOVE });
    const kept = join(there.dir, "kept");
    await cp(join(there.moves, MOVE), kept, { recursive: true });
    const activate = { type: "machine.move.activate", moveId: MOVE, agent } as const;
    const arrived = await there.call(activate);
    // ZLI closed after the message was handed over and before the move was marked as done.
    const state = JSON.parse(await readFile(join(kept, "state.json"), "utf8")) as object;
    await cp(kept, join(there.moves, MOVE), { recursive: true });
    await writeFile(
      join(there.moves, MOVE, "state.json"),
      JSON.stringify({ ...state, nextThreadId: arrived.threadId }),
    );
    there.restart();
    expect((await there.call(activate)).threadId).toBe(arrived.threadId);
    const [waiting, ...more] = (await there.projection()).queuedMessages ?? [];
    expect(more).toEqual([]);
    expect(waiting).toMatchObject({ threadId: arrived.threadId, text: "Then ship it" });
    expect(waiting?.context).toContain("from another machine");
    expect(waiting?.forkContext).toContain("Fix the login");
    expect(waiting?.permissionMode).toBeUndefined();
  });

  it("keeps a long chat whole and in order across two agents", async () => {
    const texts = ["Fix the login", "Done"];
    const speak = async (threadId: string, from: number, to: number) => {
      for (let index = from; index < to; index += 1) {
        texts.push(`message ${index}`);
        await say(here, threadId, `long-${index}`, index % 2 ? "assistant" : "user", `message ${index}`);
      }
    };
    // Both agents are over the window, so the last such one is what decides.
    await speak(CHAT, 0, 1_010);
    await here.dispatch({ type: "thread.status", threadId: CHAT, status: "stopped" });
    const second = ThreadId.parse("00000000-0000-4000-8000-0000000000a2");
    await here.dispatch({
      type: "thread.start",
      threadId: second,
      worktreeId: TREE,
      provider: "codex",
      cwd: repo,
      continues: CHAT,
      sessionId: CHAT as never,
    });
    await here.dispatch({ type: "thread.status", threadId: second, status: "idle" });
    await speak(second, 1_010, 2_020);
    await move(here, there, second, MOVE);
    const read = async () => (await there.history([CHAT, second])).map((message) => message.text);
    expect(await read()).toEqual(texts);
    expect((await there.projection()).messages?.filter((message) => message.threadId === second)).toHaveLength(1_000);
  }, 60_000);

  it.each([
    ["an attachment with other content", (text: string) => text.replace("PICTURE", "PICTUR3")],
    ["a chat that is not one", (text: string) => text.replace('"messages":[', '"messages":{')],
  ])("refuses %s before the chat leaves", async (_name, change) => {
    const picture = join(here.dir, "shot.png");
    await writeFile(picture, PNG);
    await here.dispatch({
      type: "thread.message",
      message: {
        messageId: "m3",
        threadId: CHAT,
        role: "user",
        text: "See",
        attachments: [{ name: "shot.png", mimeType: "image/png", path: picture }],
      },
    });
    const lock = {
      type: "machine.move.lock",
      moveId: MOVE,
      threadId: CHAT,
      machineId: "a",
      machineLabel: "A",
    } as const;
    await here.call(lock);
    await here.call({ type: "machine.move.pack", moveId: MOVE, have: [], files: [], memory: false });
    const path = join(here.moves, MOVE, "chat.zlimove");
    const forged = Buffer.from(change((await readFile(path)).toString("latin1")), "latin1");
    const info = { bytes: forged.byteLength, sha256: createHash("sha256").update(forged).digest("hex") };
    await there.call({
      type: "machine.move.write",
      moveId: MOVE,
      offset: 0,
      data: forged.toString("base64"),
      package: info,
    });
    await expect(there.call({ type: "machine.move.prepare", moveId: MOVE })).rejects.toThrow(
      /not what|cannot be read/u,
    );
    expect((await there.projection()).threads).toEqual([]);
  });
});

const claude = { provider: "claude-code", permissionMode: "full-access" } as const;
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from("PICTURE")]);

/** Gives the chat a Claude Code session as that agent writes one. */
async function claudeSession(on: Machine): Promise<string> {
  const id = crypto.randomUUID();
  const folder = join(on.home("claude-code"), "projects", "some-folder");
  const said = { sessionId: id, cwd: repo, permissionMode: "bypassPermissions" };
  const lines = [
    { type: "session-owner", accountUuid: "acct-1", sessionId: id },
    { type: "user", uuid: "u1", parentUuid: null, message: { role: "user", content: "PELICAN" }, ...said },
    { type: "assistant", uuid: "u2", parentUuid: "u1", message: { role: "assistant", content: [] }, ...said },
  ];
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, `${id}.jsonl`), lines.map((line) => JSON.stringify(line)).join("\n"));
  await on.dispatch({ type: "thread.provider-session", threadId: CHAT, providerSessionId: id });
  return id;
}

const say2 = (on: Machine, threadId: ThreadId) =>
  on.dispatch({ type: "thread.queue", threadId, queueId: "q1", text: "hello" });

describe("sending a folder for a new chat", () => {
  const sendFolder = async (from: Machine, to: Machine) => {
    const source = await from.call<MoveFolderSource>({
      type: "machine.move.describe-folder",
      worktreeId: TREE,
      provider: "codex",
    });
    const target = await to.call<MoveTarget>({
      type: "machine.move.probe",
      project: source.project,
      commits: source.commits,
      provider: "codex",
    });
    const projectId = target.projects[0]?.projectId;
    const info = await from.call<MovePackageInfo>({
      type: "machine.move.pack-folder",
      moveId: MOVE,
      worktreeId: TREE,
      have: projectId ? (target.have[projectId] ?? []) : [],
    });
    await transfer(from, to, MOVE, info);
    await to.call({ type: "machine.move.prepare", moveId: MOVE, ...(projectId ? { projectId } : {}) });
    return { source, target, opened: await to.call({ type: "machine.move.open-folder", moveId: MOVE }) };
  };

  it("makes a worktree with the same work, starts no chat, and leaves the folder here alone", async () => {
    await writeFile(join(repo, "new.txt"), "new\n");
    const status = await run(repo, "status", "--porcelain");
    const { source, target, opened } = await sendFolder(here, there);
    expect(source).toMatchObject({ branch: "main", changedFiles: 2, account: { email: "me@here.invalid" } });
    expect(target).toMatchObject({ folders: true, accounts: [{ accountId: LOGIN, email: "me@there.invalid" }] });
    const away = await there.projection();
    const path = away.worktrees.find((tree) => tree.worktreeId === opened.worktreeId)?.path ?? "";
    expect(await readFile(join(path, "a.txt"), "utf8")).toBe("two\n");
    expect(await readFile(join(path, "new.txt"), "utf8")).toBe("new\n");
    await expect(stat(join(path, ".env"))).rejects.toThrow();
    expect([away.threads, away.messages ?? []]).toEqual([[], []]);
    await here.call({ type: "machine.move.undo", moveId: MOVE });
    expect(await run(repo, "status", "--porcelain")).toBe(status);
    expect((await live(here)).map((thread) => thread.threadId)).toEqual([CHAT]);
    await expect(readdir(join(here.moves, MOVE))).rejects.toThrow();
  });

  it("keeps .env files that are not in Git and inner repositories here, and names the .env files that go", async () => {
    await writeFile(join(repo, ".gitignore"), "nothing\n");
    // A repository of its own inside the folder stays too.
    await mkdir(join(repo, "tools", "own"), { recursive: true });
    await run(join(repo, "tools", "own"), "init");
    await writeFile(join(repo, "tools", "own", "x.txt"), "x\n");
    await writeFile(join(repo, "tools", "a.txt"), "a\n");
    await mkdir(join(repo, "app"));
    await writeFile(join(repo, "app", ".env.local"), "KEY=untracked\n");
    await writeFile(join(repo, "app", ".env.example"), "KEY=\n");
    await writeFile(join(repo, "app", ".env.shared"), "KEY=tracked\n");
    await run(repo, "add", "app/.env.shared");
    const { source, opened } = await sendFolder(here, there);
    expect(source).toMatchObject({
      blockers: [],
      leftOut: [".env", "app/.env.local", "tools/own"],
      envFiles: ["app/.env.shared"],
    });
    const path = (await there.projection()).worktrees.find((tree) => tree.worktreeId === opened.worktreeId)?.path ?? "";
    expect((await readdir(join(path, "app"))).sort()).toEqual([".env.example", ".env.shared"]);
    expect(await readdir(join(path, "tools"))).toEqual(["a.txt"]);
    await expect(stat(join(path, ".env"))).rejects.toThrow();
    expect(await readFile(join(repo, "app", ".env.local"), "utf8")).toBe("KEY=untracked\n");
  });

  it("sends an untracked folder that holds a big ignored file", async () => {
    await mkdir(join(repo, "shots", "logs"), { recursive: true });
    await writeFile(join(repo, ".gitignore"), ".env\nlogs/\n");
    await writeFile(join(repo, "shots", "a.txt"), "a\n");
    await writeFile(join(repo, "shots", "logs", "device.log"), "");
    await truncate(join(repo, "shots", "logs", "device.log"), 60 * 1024 * 1024);
    const { source, opened } = await sendFolder(here, there);
    expect(source).toMatchObject({ blockers: [], leftOut: [] });
    const path = (await there.projection()).worktrees.find((tree) => tree.worktreeId === opened.worktreeId)?.path ?? "";
    expect(await readdir(join(path, "shots"))).toEqual(["a.txt"]);
  });

  it.runIf(process.platform === "win32")("sends the rest of a folder that has a file named nul in it", async () => {
    await writeFile(`\\\\?\\${repo}\\nul`, "x");
    const { source, opened } = await sendFolder(here, there);
    expect(source).toMatchObject({ blockers: [], leftOut: ["nul"], windowsUnsafe: [] });
    expect(opened.stage).toBe("live");
    await rm(`\\\\?\\${repo}\\nul`);
  });

  it("says why Git could not read the folder, without its warnings, in an answer the desktop accepts", async () => {
    const warnings = "warning: LF will be replaced by CRLF the next time Git touches it\n".repeat(400);
    const stderr = `${warnings}error: open("a.txt"): Permission denied\nhint: try again\n`;
    const real = git.run.bind(git);
    const spy = vi.spyOn(git, "run").mockImplementation(async (args, options) => {
      if (args[0] === "add") throw new GitProcessError(`git add failed. ${stderr}`, 128, args, "", stderr);
      return real(args, options);
    });
    closing.push(() => spy.mockRestore());
    const source = await here.call({ type: "machine.move.describe-folder", worktreeId: TREE });
    expect(MoveFolderSource.parse(source).blockers).toEqual([
      'Git could not read this folder\'s files: error: open("a.txt"): Permission denied',
    ]);
  });

  it("makes one worktree when every step is repeated by a new process", async () => {
    const twice = (on: Machine): Machine => ({
      ...on,
      call: async <T>(command: MoveCommand) => {
        await on.call(command);
        on.restart();
        return on.call<T>(command);
      },
    });
    const { opened } = await sendFolder(twice(here), twice(there));
    expect(opened.stage).toBe("live");
    expect((await there.projection()).worktrees).toHaveLength(1);
  });

  it("uses the project that is there, and removes a folder nobody opened", async () => {
    const clone = join(there.dir, "app");
    await mkdir(there.dir, { recursive: true });
    await run(root, "clone", "--quiet", repo, clone);
    await there.dispatch({ type: "project.register", path: clone });
    const source = await here.call<MoveFolderSource>({ type: "machine.move.describe-folder", worktreeId: TREE });
    // Nobody named an agent, so nobody's sign-in is read.
    expect(source.account).toBeUndefined();
    const probe = await there.call<MoveTarget>({
      type: "machine.move.probe",
      project: source.project,
      commits: source.commits,
    });
    expect(probe.accounts).toBeUndefined();
    const projectId = probe.projects[0]?.projectId as never;
    const info = await here.call<MovePackageInfo>({
      type: "machine.move.pack-folder",
      moveId: MOVE,
      worktreeId: TREE,
      have: probe.have[projectId] ?? [],
    });
    await transfer(here, there, MOVE, info);
    await expect(there.call({ type: "machine.move.open-folder", moveId: MOVE })).rejects.toThrow("not arrived");
    await there.call({ type: "machine.move.prepare", moveId: MOVE, projectId });
    expect((await run(clone, "worktree", "list")).split("\n")).toHaveLength(2);
    await there.call({ type: "machine.move.undo", moveId: MOVE });
    expect((await run(clone, "worktree", "list")).split("\n")).toHaveLength(1);
    expect((await there.projection()).projects).toHaveLength(1);
  });
});
