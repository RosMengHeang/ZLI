import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";

import {
  CommandId,
  isSecretCard,
  type RpcRequest,
  type RuntimeProjection,
  type SecretCommand,
  type SecretListResult,
  type SecretReadResult,
  SecretRequestPayload,
  ThreadId,
} from "@zli-v2/contracts";

import { type AgentSecretStore, SecretError } from "./AgentSecretStore.js";

type Engine = {
  projection(): Promise<RuntimeProjection>;
  dispatchPromise(request: RpcRequest): Promise<{ status: string }>;
};

/** Answers secret cards and hands saved secrets to the zli command. None of this reaches the event log. */
export class SecretRequests {
  /** One answer at a time, so two windows answering the same card cannot both save. */
  private answering: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly options: {
      store: AgentSecretStore;
      engine: Engine;
      git: { run(args: string[], options: { cwd: string }): Promise<{ stdout: string }> };
    },
  ) {}

  async run(command: SecretCommand): Promise<SecretListResult | SecretReadResult | Record<string, unknown>> {
    const { store } = this.options;
    switch (command.type) {
      case "secrets.list":
        return store.list(command.projectId);
      case "secrets.remove":
        return store.remove(command.secretId);
      case "secrets.ref":
        return { ref: store.ref(command.projectId, command.name) };
      case "secrets.read":
        return this.read(command.projectId, command.refs);
      case "secrets.writeEnv":
        return this.writeEnv(command.worktreeId, command.ref);
      case "secrets.answer":
        return this.inTurn(() => this.answer(command));
      case "secrets.save":
        return this.inTurn(() => this.save(command));
    }
  }

  /** In turn with the saves, so one that is under way cannot leave a secret behind. */
  forgetRemovedProjects(): Promise<void> {
    return this.inTurn(async () => {
      const { projects } = await this.options.engine.projection();
      await this.options.store.keepProjects(new Set(projects.map((project) => project.projectId)));
    });
  }

  /**
   * The command without the codes of other projects' secrets. A draft keeps its text when the person switches it to
   * another project, and a message can be passed on, but a code is only for the project it was saved in.
   */
  async withoutForeignCodes(request: RpcRequest): Promise<RpcRequest> {
    // These name a secret by its code, and check its project themselves.
    if (request.command.type.startsWith("secrets.")) return request;
    const codes = this.options.store.codes();
    const used = new Set<string>();
    editText(request.command, (text) => {
      for (const { code } of codes) if (text.includes(code)) used.add(code);
      return text;
    });
    if (used.size === 0) return request;
    const projectId = projectOf(request.command, await this.options.engine.projection());
    const foreign = codes.filter((entry) => used.has(entry.code) && entry.projectId !== projectId);
    const command = editText(request.command, (text) =>
      foreign.reduce((rest, { code }) => rest.replaceAll(code, "[code hidden]"), text),
    ) as RpcRequest["command"];
    return { ...request, command };
  }
  private async read(projectId: string, refs: readonly string[]): Promise<SecretReadResult> {
    const { projects } = await this.options.engine.projection();
    if (!projects.some((project) => project.projectId === projectId))
      throw new SecretError("The project this command runs in is gone.");
    return {
      values: Object.fromEntries(
        refs.map((ref) => {
          const { secret, value } = this.options.store.read(projectId, ref);
          return [secret.name, value];
        }),
      ),
    };
  }

  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const done = this.answering.then(work);
    this.answering = done.catch(() => undefined);
    return done;
  }

  private async save(command: Extract<SecretCommand, { type: "secrets.save" }>): Promise<{ refs: string[] }> {
    const projection = await this.options.engine.projection();
    if (!projection.projects.some((project) => project.projectId === command.projectId))
      throw new SecretError("The project this chat works in is gone.");
    const refs: string[] = [];
    for (const { name, value } of command.secrets)
      refs.push(await this.options.store.add(command.projectId, name, value));
    return { refs };
  }

  private async answer(command: Extract<SecretCommand, { type: "secrets.answer" }>): Promise<{ saved: boolean }> {
    const { store, engine } = this.options;
    const projection = await engine.projection();
    const request = isSecretCard(command.requestId)
      ? (projection.requests ?? []).find(
          (entry) => entry.requestId === command.requestId && entry.threadId === command.threadId,
        )
      : undefined;
    const payload = SecretRequestPayload.safeParse(request?.payload);
    if (!payload.success) throw new SecretError("This request was already answered or closed.");
    const { name, envFile } = payload.data.secret;

    // A trailing line break comes along with a copy; any other space may be part of the secret.
    const value = command.value?.replace(/[\r\n]+$/u, "");
    let text = `I declined to share ${name}. Go on without it, or tell me what else would work.`;
    let secretId: string | undefined;
    if (value !== undefined) {
      if (value.trim() === "" || value.includes("\0")) throw new SecretError("Paste the secret first.");
      const thread = projection.threads.find((entry) => entry.threadId === command.threadId);
      const projectId = projection.worktrees.find((entry) => entry.worktreeId === thread?.worktreeId)?.projectId;
      if (!projectId) throw new SecretError("The project this chat works in is gone.");
      secretId = (await store.save({ projectId, name, value, keep: command.keep === true, envFile })).secretId;
      const ref = store.ref(projectId, name);
      text = [
        `I saved ${name}. Use it with: zli secret run ${ref} -- <command>`,
        ...(envFile ? [`To put it in ${envFile}: zli secret write ${ref}`] : []),
      ].join("\n");
    }

    const threadId = ThreadId.parse(command.threadId);
    const closed = await this.dispatch({ type: "thread.request.resolved", threadId, requestId: command.requestId });
    if (!closed) {
      if (secretId) await store.remove(secretId);
      throw new SecretError("This request was already answered or closed.");
    }
    if (!(await this.dispatch({ type: "thread.queue", queueId: randomUUID(), threadId, text })))
      throw new SecretError("The answer was recorded, but the agent could not be told. Send it a message to go on.");
    return { saved: value !== undefined };
  }

  private async dispatch(command: RpcRequest["command"]): Promise<boolean> {
    const receipt = await this.options.engine.dispatchPromise({
      protocolVersion: 1,
      commandId: CommandId.parse(randomUUID()),
      command,
    });
    return receipt.status !== "rejected";
  }

  /** Writes only to the file the person saw on the card, and only where Git will not pick it up. */
  private async writeEnv(worktreeId: string, ref: string): Promise<{ output: string }> {
    const projection = await this.options.engine.projection();
    const worktree = projection.worktrees.find((entry) => entry.worktreeId === worktreeId);
    const project = projection.projects.find((entry) => entry.projectId === worktree?.projectId);
    if (!worktree || !project) throw new SecretError("The folder this agent works in is gone.");
    const { secret, value } = this.options.store.read(project.projectId, ref);
    const { name, envFile } = secret;
    if (!envFile)
      throw new SecretError(
        `The person did not agree to write ${name} to a file. Ask with request_secret and env_file, and replace set to true.`,
      );

    const path = join(worktree.path, ...envFile.split("/"));
    const root = await realpath(worktree.path);
    const folder = await realpath(dirname(path)).catch(() => {
      throw new SecretError(`The folder for ${envFile} does not exist yet.`);
    });
    const inside = relative(root, folder);
    const existing = await lstat(path, { bigint: true }).catch(() => undefined);
    if (inside === ".." || inside.startsWith(`..${sep}`) || /^(?:[a-z]:|[\\/])/iu.test(inside))
      throw new SecretError(`${envFile} leads outside your folder.`);
    if (existing && !existing.isFile()) throw new SecretError(`${envFile} is not a plain file.`);
    if (!(await this.gitLeavesOut(folder, basename(path))))
      throw new SecretError(`Git does not ignore ${envFile}, so the secret could be committed. Ignore it first.`);

    // Written in place: a temporary file beside it would have a name Git may not ignore.
    const file = await open(
      path,
      constants.O_RDWR | (existing ? (constants.O_NOFOLLOW ?? 0) : constants.O_CREAT | constants.O_EXCL),
      0o600,
    );
    try {
      // The checks above went by name, and a name can point elsewhere by now.
      const opened = await file.stat({ bigint: true });
      const named = await lstat(path, { bigint: true });
      if (
        !opened.isFile() ||
        named.ino !== opened.ino ||
        (existing && existing.ino !== opened.ino) ||
        (await realpath(dirname(path))) !== folder
      )
        throw new SecretError(`${envFile} changed while ZLI was checking it. Try again.`);
      if (opened.nlink > 1n)
        throw new SecretError(
          `${envFile} shares its contents with another file, so the secret would end up there too.`,
        );
      await overwrite(file, withEnvValue(await file.readFile("utf8"), name, value));
    } finally {
      await file.close();
    }
    return { output: `${name} is in ${envFile}.` };
  }

  /**
   * Whether no repository around the file would pick it up. The nearest one must ignore it, which a tracked file never
   * is. One further out sees a repository inside it as a single entry, unless it already tracked the file before.
   */
  private async gitLeavesOut(folder: string, file: string): Promise<boolean> {
    let nearest = true;
    for (let at = folder; ; at = dirname(at)) {
      const repository = await lstat(join(at, ".git")).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw new SecretError(`ZLI can't tell whether Git tracks ${file}: ${at} can't be read.`);
      });
      if (repository) {
        const path = relative(at, join(folder, file)).split(sep).join("/");
        const args = nearest
          ? ["check-ignore", "--quiet", "--", path]
          : ["--literal-pathspecs", "ls-files", "--", path];
        const result = await this.options.git.run(args, { cwd: at }).catch(() => undefined);
        if (!result || (!nearest && result.stdout.trim() !== "")) return false;
        nearest = false;
      }
      if (dirname(at) === at) return true;
    }
  }
}

/** A copy with every text in it edited, also in long pastes, which travel as attached text files. */
function editText(value: unknown, edit: (text: string) => string): unknown {
  if (typeof value === "string") return edit(value);
  if (Array.isArray(value)) return value.map((entry) => editText(entry, edit));
  if (typeof value !== "object" || value === null) return value;
  const { mimeType, dataBase64, ...rest } = value as Record<string, unknown>;
  if (typeof mimeType !== "string" || typeof dataBase64 !== "string")
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, editText(entry, edit)]));
  if (mimeType !== "text/plain") return value;
  const text = Buffer.from(dataBase64, "base64").toString("utf8");
  const edited = edit(text);
  return edited === text ? value : { ...rest, mimeType, dataBase64: Buffer.from(edited, "utf8").toString("base64") };
}

/** The project whose agents get a command's text, or undefined when that is not known. */
function projectOf(command: RpcRequest["command"], state: RuntimeProjection): string | undefined {
  const fields = command as Record<string, unknown>;
  const { taskId, goalId, routineId, buddyId } = fields;
  const inFolder = (worktreeId: unknown) => state.worktrees.find((entry) => entry.worktreeId === worktreeId)?.projectId;
  const inChat = (threadId: unknown) =>
    inFolder(state.threads.find((entry) => entry.threadId === threadId)?.worktreeId);
  const folder = inFolder(fields.worktreeId) ?? inChat(fields.targetThreadId ?? fields.threadId);
  if (folder) return folder;
  for (const part of [fields, ...Object.values(fields)]) {
    const projectId = (part as { projectId?: unknown } | null | undefined)?.projectId;
    if (typeof projectId === "string") return projectId;
  }
  const work =
    state.tasks?.find((entry) => entry.taskId === taskId) ??
    state.goals?.find((entry) => entry.goalId === goalId) ??
    state.routines?.find((entry) => entry.routineId === routineId);
  if (work) return work.projectId;
  // Every buddy talks from a folder in the same project.
  const team = command.type === "buddies.team.send";
  const buddy = state.buddies?.find((entry) => (team ? entry.home !== undefined : entry.buddyId === buddyId));
  return inChat(buddy?.chatThreadId) ?? inFolder(buddy?.home?.worktreeId);
}

/** Replaces what an open file holds. */
async function overwrite(file: FileHandle, text: string): Promise<void> {
  const bytes = Buffer.from(text, "utf8");
  for (let at = 0; at < bytes.length; ) at += (await file.write(bytes, at, bytes.length - at, at)).bytesWritten;
  await file.truncate(bytes.length);
}

/** The dotenv text with NAME set: its line replaced, or a new line at the end. */
export function withEnvValue(text: string, name: string, value: string): string {
  const line = `${name}=${quoteEnvValue(value)}`;
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  // A quoted value may span lines, so the whole assignment is matched.
  const assignment = new RegExp(
    `^[ \\t]*(?:export[ \\t]+)?${name}[ \\t]*=[ \\t]*(?:'[^']*'|"(?:\\\\.|[^"\\\\])*"|\`[^\`]*\`|[^\\r\\n]*)[^\\r\\n]*`,
    "gmu",
  );
  if (text.search(assignment) >= 0) return text.replace(assignment, () => line);
  return `${text}${text === "" || text.endsWith("\n") ? "" : newline}${line}${newline}`;
}

/** Quoted so dotenv readers take it as written: only double quotes and bare values expand `$`. */
function quoteEnvValue(value: string): string {
  if (/^[\w./:@%+=,-]+$/u.test(value)) return value;
  const quote = ["'", "`"].find((mark) => !value.includes(mark));
  if (!quote)
    throw new SecretError("This secret mixes quotes that a .env file can't hold. Use zli secret run instead.");
  return `${quote}${value}${quote}`;
}
