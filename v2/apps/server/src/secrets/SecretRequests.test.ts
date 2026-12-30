import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type RpcRequest, type RuntimeProjection, SECRET_TTL_MS, type SecretCommand } from "@zli-v2/contracts";
import { afterEach, describe, expect, it } from "vitest";

import { GitProcess } from "../git/GitProcess.js";
import { AgentSecretStore } from "./AgentSecretStore.js";
import { SecretBox } from "./SecretBox.js";
import { SecretRequests, withEnvValue } from "./SecretRequests.js";

const projectId = "40000000-0000-4000-8000-000000000001";
const threadId = "50000000-0000-4000-8000-000000000001";
const VALUE = "sk_test_ do not leak ";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "zli-secrets-"));
  dirs.push(dir);
  return dir;
};

async function setup(options: { box?: SecretBox | undefined; envFile?: string; now?: () => number } = {}) {
  const folder = scratch();
  const path = join(scratch(), "agent-secrets.json");
  const box = "box" in options ? options.box : SecretBox.withKey(randomBytes(32));
  const store = new AgentSecretStore({ path, ...(box ? { box } : {}), ...(options.now ? { now: options.now } : {}) });
  await store.load();
  store.close();
  const state = {
    projects: [
      { projectId, name: "web", path: folder },
      { projectId: "other", name: "api", path: folder },
    ],
    worktrees: [
      { worktreeId: "w1", projectId, path: folder },
      { worktreeId: "w2", projectId: "other", path: folder },
    ],
    threads: [
      { threadId, worktreeId: "w1" },
      { threadId: "there", worktreeId: "w2" },
    ],
    tasks: [{ taskId: "job", projectId: "other" }],
    buddies: [{ buddyId: "pip", chatThreadId: "there", home: { worktreeId: "w2", path: folder } }],
    requests: [
      {
        requestId: "zli-secret-1",
        threadId,
        kind: "user-input",
        payload: {
          title: "Needs a secret: API_KEY",
          secret: { name: "API_KEY", reason: "Test", ...(options.envFile ? { envFile: options.envFile } : {}) },
        },
      },
    ],
  };
  const sent: RpcRequest["command"][] = [];
  const requests = new SecretRequests({
    store,
    git: new GitProcess(),
    engine: {
      projection: async () => state as unknown as RuntimeProjection,
      dispatchPromise: async ({ command }) => {
        sent.push(command);
        if (command.type === "thread.request.resolved") {
          if (state.requests.length === 0) return { status: "rejected" };
          state.requests = [];
        }
        return { status: "accepted" };
      },
    },
  });
  const run = (command: Record<string, unknown>) => requests.run(command as SecretCommand);
  const answer = (extra: Record<string, unknown>) =>
    run({ type: "secrets.answer", threadId, requestId: "zli-secret-1", ...extra });
  // Kept from the save, as an agent keeps it, so a later use fails for its own reason.
  let ref: string | undefined;
  const code = async () => {
    ref ??= ((await run({ type: "secrets.ref", projectId, name: "API_KEY" })) as { ref: string }).ref;
    return ref;
  };
  const read = async () => run({ type: "secrets.read", projectId, refs: [await code()] });
  const write = async (worktreeId = "w1") => run({ type: "secrets.writeEnv", worktreeId, ref: await code() });
  return { store, path, box, folder, sent, run, answer, read, write, code, state, requests };
}

describe("SecretRequests", () => {
  it("seals the value on disk and tells the agent only the name", async () => {
    const { answer, read, run, path, sent } = await setup();
    await answer({ value: `${VALUE}\r\n` });
    expect(await read()).toEqual({ values: { API_KEY: VALUE } });
    expect(readFileSync(path, "utf8")).not.toContain("sk_test_");
    expect(JSON.stringify(sent)).not.toContain("sk_test_");
    expect(JSON.stringify(await run({ type: "secrets.list" }))).not.toMatch(/sk_test_|sealed/u);
    expect(sent.map((command) => command.type)).toEqual(["thread.request.resolved", "thread.queue"]);
  });

  it("saves one answer when two windows answer at once", async () => {
    const { answer, read, sent } = await setup();
    const results = await Promise.allSettled([answer({ value: "first" }), answer({ value: "second" })]);
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
    expect(await read()).toEqual({ values: { API_KEY: "first" } });
    expect(sent.filter((command) => command.type === "thread.queue")).toHaveLength(1);
  });

  it("saves nothing when declined, and nothing for a card that is not a secret card", async () => {
    const { answer, read, sent } = await setup();
    await expect(answer({ requestId: "zli-ask-1", value: "x" })).rejects.toThrow("already answered");
    await answer({});
    expect(sent.at(-1)).toMatchObject({ type: "thread.queue", text: expect.stringContaining("declined") });
    await expect(read()).rejects.toThrow("No secret called API_KEY");
  });

  it("refuses to save without a keychain key, and leaves the card open", async () => {
    const { answer, sent } = await setup({ box: undefined });
    await expect(answer({ value: VALUE })).rejects.toThrow("no safe place");
    expect(sent).toEqual([]);
  });

  it("deletes a secret after 24 hours unless the person keeps it", async () => {
    let now = Date.now();
    const { answer, read, path, box, store } = await setup({ now: () => now });
    await answer({ value: VALUE });
    await read();
    await store.save({ projectId, name: "KEPT", value: "kept", keep: true });
    now += SECRET_TTL_MS;
    await expect(read()).rejects.toThrow("expired");
    const later = new AgentSecretStore({ path, ...(box ? { box } : {}), now: () => now });
    await later.load();
    later.close();
    expect(later.read(projectId, later.ref(projectId, "KEPT")).value).toBe("kept");
    expect(readFileSync(path, "utf8")).not.toContain("API_KEY");
  });

  it("does not open a value moved to another project in the file", async () => {
    const { answer, path, box } = await setup();
    await answer({ value: VALUE, keep: true });
    writeFileSync(path, readFileSync(path, "utf8").replace(projectId, "other"));
    const moved = new AgentSecretStore({ path, ...(box ? { box } : {}) });
    await moved.load();
    moved.close();
    expect(() => moved.ref("other", "API_KEY")).toThrow("can't be opened");
    // It does not stand in the way of one with the same name elsewhere.
    await moved.save({ projectId, name: "API_KEY", value: "fresh", keep: false });
    expect(moved.read(projectId, moved.ref(projectId, "API_KEY")).value).toBe("fresh");
  });

  it("gives a value only for its exact code, and keeps the code out of the file and the list", async () => {
    const { answer, run, path, write } = await setup({ envFile: ".env" });
    await answer({ value: VALUE });
    const { ref } = (await run({ type: "secrets.ref", projectId, name: "API_KEY" })) as { ref: string };
    const code = ref.split(":")[1] ?? "none";
    expect(readFileSync(path, "utf8") + JSON.stringify(await run({ type: "secrets.list" }))).not.toContain(code);
    for (const wrong of [`API_KEY:${"A".repeat(22)}`, `OTHER_KEY:${code}`, "API_KEY:"])
      await expect(run({ type: "secrets.read", projectId, refs: [wrong] }), wrong).rejects.toThrow("Ask again");
    await expect(run({ type: "secrets.ref", projectId: "other", name: "API_KEY" })).rejects.toThrow("No secret");
    await expect(write("w2")).rejects.toThrow("another project");
  });

  it("saves a pasted key beside the others, never in place of one", async () => {
    const { answer, read, run, path, sent } = await setup();
    await answer({ value: "kept", keep: true });
    await read();
    const save = async (...values: string[]) =>
      (await run({
        type: "secrets.save",
        projectId,
        secrets: values.map((value) => ({ name: "API_KEY", value })),
      })) as { refs: string[] };
    const [one = "", two = "", again] = (await save("pasted-1", "pasted-2", "pasted-1")).refs;
    expect([one, two].map((ref) => ref.split(":")[0])).toEqual(["API_KEY_2", "API_KEY_3"]);
    expect(again).toBe(one);
    expect(await run({ type: "secrets.read", projectId, refs: [one, two] })).toEqual({
      values: { API_KEY_2: "pasted-1", API_KEY_3: "pasted-2" },
    });
    expect(await read()).toEqual({ values: { API_KEY: "kept" } });
    expect(readFileSync(path, "utf8")).not.toContain("pasted-1");
    expect(JSON.stringify(sent)).not.toContain("pasted-1");
    await expect(run({ type: "secrets.save", projectId: "gone", secrets: [] })).rejects.toThrow("gone");
  });

  it("forgets the secrets of a removed project", async () => {
    const { answer, read, state, requests, store, path } = await setup();
    // Removed while the save is still under way.
    const saving = answer({ value: VALUE, keep: true });
    const forgotten = requests.forgetRemovedProjects();
    await saving;
    await expect(read()).resolves.toEqual({ values: { API_KEY: VALUE } });
    state.projects = state.projects.filter((project) => project.projectId !== projectId);
    await expect(read()).rejects.toThrow("gone");
    await forgotten;
    await requests.forgetRemovedProjects();
    expect(store.list().secrets).toEqual([]);
    expect(readFileSync(path, "utf8")).not.toContain("API_KEY");
  });

  it("refuses a .env file that is ignored but already committed", async () => {
    const { answer, write, folder } = await setup({ envFile: ".env" });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: folder, stdio: "ignore" });
    git("init", "-q");
    writeFileSync(join(folder, ".gitignore"), ".env\n");
    writeFileSync(join(folder, ".env"), "A=1\n");
    git("add", "-f", ".env");
    await answer({ value: VALUE });
    await expect(write()).rejects.toThrow("Git does not ignore");
    expect(readFileSync(join(folder, ".env"), "utf8")).toBe("A=1\n");
  });

  it("writes to the agreed .env file only when Git ignores it", async () => {
    const { answer, write, folder } = await setup({ envFile: ".env.local" });
    execFileSync("git", ["init", "-q"], { cwd: folder });
    await answer({ value: "a$b c" });
    await expect(write()).rejects.toThrow("Git does not ignore .env.local");
    writeFileSync(join(folder, ".gitignore"), ".env*\n");
    writeFileSync(join(folder, ".env.local"), "OTHER=1\nAPI_KEY=old\n");
    await write();
    expect(readFileSync(join(folder, ".env.local"), "utf8")).toBe("OTHER=1\nAPI_KEY='a$b c'\n");
  });

  it("asks the repository the file is in, not only the one around it", async () => {
    const { folder, answer, write } = await setup({ envFile: "tools/.env" });
    execFileSync("git", ["init", "-q"], { cwd: folder });
    writeFileSync(join(folder, ".gitignore"), ".env\n");
    mkdirSync(join(folder, "tools"));
    execFileSync("git", ["init", "-q"], { cwd: join(folder, "tools") });
    await answer({ value: VALUE });
    await expect(write()).rejects.toThrow("Git does not ignore");
    writeFileSync(join(folder, "tools", ".gitignore"), ".env\n");
    await expect(write()).resolves.toMatchObject({ output: expect.stringContaining("tools/.env") });
  });

  it("gives a value only to a command in the secret's own project", async () => {
    const { answer, run, code } = await setup();
    await answer({ value: VALUE });
    await expect(run({ type: "secrets.read", projectId: "other", refs: [await code()] })).rejects.toThrow(
      "another project",
    );
  });

  it("takes a secret's code out of text on its way to another project", async () => {
    const { answer, run, code, requests } = await setup();
    await answer({ value: VALUE, keep: true });
    const text = `[API_KEY is saved in ZLI. Use it with: zli secret run ${await code()} -- <command>]`;
    const pass = async (command: Record<string, unknown>) =>
      JSON.stringify((await requests.withoutForeignCodes({ command } as unknown as RpcRequest)).command);
    const secret = (await code()).split(":")[1] as string;
    for (const command of [
      { type: "thread.send", threadId, text },
      { type: "thread.a2a", sourceThreadId: "there", targetThreadId: threadId, text },
      { type: "routine.create", routine: { projectId, goal: text } },
      { type: "secrets.read", projectId: "other", refs: [await code()] },
    ])
      expect(await pass(command), JSON.stringify(command)).toBe(JSON.stringify(command));
    for (const command of [
      { type: "thread.send", threadId: "there", text },
      { type: "thread.send", threadId: "there", text: `_${await code()}_ and ${await code()}text` },
      { type: "thread.a2a", sourceThreadId: threadId, targetThreadId: "there", text },
      { type: "terminal.create", worktreeId: "w2", projectId, args: ["-p", text] },
      { type: "routine.create", routine: { projectId: "other", goal: text } },
      { type: "task.revise", taskId: "job", note: text },
      { type: "buddy.chat.send", buddyId: "pip", text },
      { type: "buddies.team.send", text },
      { type: "thread.send", threadId: "unknown", text },
    ]) {
      const passed = await pass(command);
      expect(passed, JSON.stringify(command)).not.toContain(secret);
      expect(passed).toContain("API_KEY:[code hidden]");
    }

    const file = (mimeType: string, content: string) => ({
      name: "paste",
      mimeType,
      dataBase64: Buffer.from(content).toString("base64"),
    });
    const attachments = [file("text/plain", `é ${text}`), file("image/png", text), file("text/plain", "nothing")];
    const sent = { type: "thread.send", threadId: "there", text: "See the file", attachments };
    const [paste, ...others] = JSON.parse(await pass(sent)).attachments;
    expect(Buffer.from(paste.dataBase64, "base64").toString()).toBe(`é ${text.replace(secret, "[code hidden]")}`);
    expect(others).toEqual(attachments.slice(1));
    // Something else of the same length is not a code.
    const time = { type: "thread.send", threadId: "there", text: "ref:abcdefghijklmnopqrstuv" };
    expect(await pass(time)).toBe(JSON.stringify(time));
    expect(await run({ type: "secrets.read", projectId, refs: [await code()] })).toEqual({
      values: { API_KEY: VALUE },
    });
  });

  it("refuses a .env file that is a second name of another file", async () => {
    const { folder, answer, write } = await setup({ envFile: ".env" });
    execFileSync("git", ["init", "-q"], { cwd: folder });
    writeFileSync(join(folder, ".gitignore"), ".env\n");
    writeFileSync(join(folder, "settings.txt"), "A=1\n");
    linkSync(join(folder, "settings.txt"), join(folder, ".env"));
    await answer({ value: VALUE });
    await expect(write()).rejects.toThrow("shares its contents");
    expect(readFileSync(join(folder, "settings.txt"), "utf8")).toBe("A=1\n");
  });

  it("writes the agreed .env file in a folder no repository is around, where nothing can commit it", async () => {
    const { answer, write } = await setup({ envFile: ".env" });
    await answer({ value: VALUE });
    await expect(write()).resolves.toMatchObject({ output: expect.stringContaining(".env") });
  });

  it("asks every repository around the file, also in a project without Git", async () => {
    const { folder, answer, write, state } = await setup({ envFile: "tools/.env" });
    for (const project of state.projects) Object.assign(project, { git: false });
    const tools = join(folder, "tools");
    mkdirSync(tools);
    execFileSync("git", ["init", "-q"], { cwd: tools });
    await answer({ value: VALUE });
    await expect(write()).rejects.toThrow("Git does not ignore");
    writeFileSync(join(tools, ".gitignore"), ".env\n");
    await expect(write()).resolves.toMatchObject({ output: expect.stringContaining("tools/.env") });

    // Tracked by the outer repository from before the inner one was made.
    rmSync(join(tools, ".git"), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: folder });
    execFileSync("git", ["add", "-f", "tools/.env"], { cwd: folder });
    execFileSync("git", ["init", "-q"], { cwd: tools });
    await expect(write()).rejects.toThrow("Git does not ignore");
  });

  it("shortens and keeps the rest of a file it rewrites", async () => {
    const { folder, answer, write } = await setup({ envFile: ".env" });
    writeFileSync(join(folder, ".env"), `API_KEY=${"é".repeat(200)}\nB=2\n`);
    await answer({ value: "short" });
    await write();
    expect(readFileSync(join(folder, ".env"), "utf8")).toBe("API_KEY=short\nB=2\n");
  });

  it("does not write a file the card did not name, or through a link out of the folder", async () => {
    const plain = await setup();
    await plain.answer({ value: "x" });
    await expect(plain.write()).rejects.toThrow("did not agree");

    const linked = await setup({ envFile: "out/.env" });
    const outside = scratch();
    mkdirSync(join(outside, "x"));
    symlinkSync(outside, join(linked.folder, "out"), "junction");
    await linked.answer({ value: "x" });
    await expect(linked.write()).rejects.toThrow("outside your folder");
  });
});

describe("withEnvValue", () => {
  it("replaces a value that spans lines, keeps the rest, and quotes what needs it", () => {
    expect(withEnvValue("", "A", "x")).toBe("A=x\n");
    expect(withEnvValue("B=1", "A", "it's")).toBe("B=1\nA=`it's`\n");
    expect(withEnvValue("export A='1\n2'\r\nAA=3\r\n", "A", "k\ney")).toBe("A='k\ney'\r\nAA=3\r\n");
    expect(() => withEnvValue("", "A", "'`")).toThrow("mixes quotes");
  });
});
