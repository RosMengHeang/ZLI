import {
  isSecretCard,
  type ProjectProjection,
  type RuntimeProjection,
  SECRET_CARD_PREFIX,
  SecretListResult,
  SecretReadResult,
  SecretRef,
  SecretRequestPayload,
} from "@zli-v2/contracts";
import * as z from "zod";

import { BrowserControlError } from "../browser/BrowserControlActions.js";

export type SecretAction = "secretrequest" | "secretread" | "secretwrite";

export type SecretActionHost = {
  projection(): RuntimeProjection;
  caller(
    input: Record<string, unknown>,
    state: RuntimeProjection,
  ): { worktreeId: string; project: ProjectProjection; threadId?: string | undefined };
  run(command: Record<string, unknown>): Promise<unknown>;
  newId(): string;
};

const RequestInput = SecretRequestPayload.shape.secret
  .omit({ envFile: true })
  .extend({ env_file: SecretRequestPayload.shape.secret.shape.envFile, replace: z.boolean().optional() });
const ReadInput = z.object({ refs: z.array(SecretRef).min(1).max(20) });
const WriteInput = z.object({ ref: SecretRef });

function parse<T extends z.ZodType>(schema: T, raw: unknown): z.infer<T> {
  const parsed = schema.safeParse(raw ?? {});
  if (!parsed.success) throw new BrowserControlError(parsed.error.issues[0]?.message ?? "Check the tool input.", 400);
  return parsed.data;
}

function usage(ref: string, envFile: string | undefined): string {
  const name = ref.split(":")[0];
  return `Run commands that need it with: zli secret run ${ref} -- <command>. The command gets it as the environment variable ${name}, and ZLI hides it in the output. To use $${name} in the command line itself, wrap it: zli secret run ${ref} -- sh -c '...'.${envFile ? ` To put it in ${envFile}: zli secret write ${ref}.` : ""} Never print it or copy it anywhere else, and keep the code in this chat.`;
}

/** request_secret, and what the zli secret command needs. Only secretread returns values, for zli secret run. */
export function createSecretActions(host: SecretActionHost): Record<SecretAction, (raw: unknown) => Promise<unknown>> {
  const saved = async (projectId: string) =>
    SecretListResult.parse(await host.run({ type: "secrets.list", projectId }));

  return {
    secretrequest: async (raw) => {
      const { replace, env_file: envFile, ...input } = parse(RequestInput, raw);
      const state = host.projection();
      const { worktreeId, project, threadId } = host.caller((raw ?? {}) as Record<string, unknown>, state);
      const { secrets, problem } = await saved(project.projectId);
      if (problem) throw new BrowserControlError(problem, 409);
      const existing = secrets.find((secret) => secret.name === input.name);
      // Only a chat that proved where it works gets the code; any other asks the person again.
      if (existing && threadId && !replace && (!envFile || existing.envFile === envFile)) {
        const { ref } = z
          .object({ ref: SecretRef })
          .parse(await host.run({ type: "secrets.ref", projectId: project.projectId, name: input.name }));
        return { saved: true, note: `${input.name} is already saved. ${usage(ref, existing.envFile)}` };
      }

      const active = state.threads
        .filter((candidate) => candidate.worktreeId === worktreeId)
        .filter((candidate) => threadId === undefined || candidate.threadId === threadId)
        .filter((candidate) => ["working", "starting", "waiting"].includes(candidate.status));
      const terminal = (state.terminals ?? []).some(
        (candidate) =>
          candidate.worktreeId === worktreeId &&
          candidate.kind === "agent" &&
          ["running", "starting"].includes(candidate.status),
      );
      // The card names who asks, so a caller without proof gets one only when it can be nobody else.
      if (!threadId && active.length > 0 && (active.length > 1 || terminal))
        throw new BrowserControlError(
          "Several agents work in this folder and ZLI can't tell which one asks. Use the request_secret tool instead of the zli command.",
          409,
        );
      const thread = active[0];
      if (!thread)
        throw new BrowserControlError(
          "No chat of yours is running here, and ZLI asks for secrets only in chats. Ask the person to set it up themselves.",
          404,
        );
      const open = (state.requests ?? []).some(
        (request) =>
          request.threadId === thread.threadId &&
          isSecretCard(request.requestId) &&
          (request.payload.secret as { name?: unknown } | undefined)?.name === input.name,
      );
      if (!open)
        await host.run({
          type: "thread.request",
          request: {
            requestId: `${SECRET_CARD_PREFIX}${host.newId()}`,
            threadId: thread.threadId,
            kind: "user-input",
            payload: {
              title: `Needs a secret: ${input.name}`,
              secret: { ...input, ...(envFile ? { envFile } : {}) },
            } satisfies SecretRequestPayload,
          },
        });
      return {
        asked: true,
        note: `The person sees a card to enter ${input.name}. You never see the value. End your turn now; their answer arrives as your next message, with the command to use it.`,
      };
    },
    secretread: async (raw) => {
      const { refs } = parse(ReadInput, raw);
      const { project } = host.caller((raw ?? {}) as Record<string, unknown>, host.projection());
      return SecretReadResult.parse(await host.run({ type: "secrets.read", projectId: project.projectId, refs }));
    },
    secretwrite: async (raw) => {
      const { ref } = parse(WriteInput, raw);
      const { worktreeId } = host.caller((raw ?? {}) as Record<string, unknown>, host.projection());
      return host.run({ type: "secrets.writeEnv", worktreeId, ref });
    },
  };
}
