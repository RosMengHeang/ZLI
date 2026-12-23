import { readFile, stat } from "node:fs/promises";
import { extname, isAbsolute, resolve } from "node:path";

import {
  type AttachmentMimeType,
  MAX_VISUAL_HTML_CHARS,
  type RuntimeProjection,
  type ThreadProjection,
} from "@zli-v2/contracts";
import * as z from "zod";

import { BrowserControlError } from "../browser/BrowserControlActions.js";

export const SHOW_ACTIONS = ["showhtml", "showimage"] as const;
export type ShowAction = (typeof SHOW_ACTIONS)[number];

/** The runtime keeps chat attachments up to this size. */
export const MAX_SHOWN_IMAGE_BYTES = 10 * 1024 * 1024;

const IMAGE_TYPES: Record<string, AttachmentMimeType> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
};

const SHOWN = "Shown in the chat.";

export type ShowActionHost = {
  projection(): RuntimeProjection;
  /** The caller's worktree folder, from its cwd or worktree id. */
  caller(input: Record<string, unknown>, state: RuntimeProjection): { worktreeId: string; path: string };
  run(command: Record<string, unknown>): Promise<unknown>;
  newId(): string;
  readonly now?: () => Date;
  readonly readFile?: (path: string) => Promise<Buffer>;
  readonly fileSize?: (path: string) => Promise<number | undefined>;
};

const Inputs = {
  showhtml: z.object({
    html: z
      .string({ error: "Pass the page's HTML." })
      .min(1, "Pass the page's HTML.")
      .max(MAX_VISUAL_HTML_CHARS, `The page is over ${MAX_VISUAL_HTML_CHARS / 1024} KB. Make it smaller.`),
    title: z.string({ error: "Give the page a short title." }).trim().min(1, "Give the page a short title.").max(120),
    height: z.number().int().min(40).max(4_000).optional(),
  }),
  showimage: z.object({
    path: z.string({ error: "Pass the image file's path." }).trim().min(1, "Pass the image file's path.").max(4_000),
    caption: z.string().trim().min(1).max(1_000).optional(),
    cwd: z.string().optional(),
  }),
} satisfies Record<ShowAction, z.ZodType>;

function parse<A extends ShowAction>(action: A, raw: unknown): z.infer<(typeof Inputs)[A]> {
  const parsed = Inputs[action].safeParse(raw);
  if (!parsed.success) throw new BrowserControlError(parsed.error.issues[0]?.message ?? "Check the tool input.", 400);
  return parsed.data as z.infer<(typeof Inputs)[A]>;
}

/** show_html and show_image: a page or a picture in the caller's own chat, in the turn it is working on. */
export function createShowActions(host: ShowActionHost): Record<ShowAction, (raw: unknown) => Promise<unknown>> {
  const now = host.now ?? (() => new Date());
  const read = host.readFile ?? ((path: string) => readFile(path));
  const fileSize =
    host.fileSize ??
    (async (path: string) => {
      const info = await stat(path).catch(() => undefined);
      return info?.isFile() ? info.size : undefined;
    });

  /** The caller is known only by its worktree, so it shows in the chat working there now. */
  const callerChat = (raw: unknown): { thread: ThreadProjection; folder: string } => {
    const state = host.projection();
    const { worktreeId, path } = host.caller((raw ?? {}) as Record<string, unknown>, state);
    const thread = state.threads
      .filter((candidate) => candidate.worktreeId === worktreeId)
      .filter((candidate) => ["working", "starting", "waiting"].includes(candidate.status))
      .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""))[0];
    if (!thread)
      throw new BrowserControlError(
        "No chat of yours is running here, so there is nowhere to show it. ZLI shows these only in chats.",
        404,
      );
    return { thread, folder: path };
  };

  return {
    showhtml: async (raw) => {
      const input = parse("showhtml", raw);
      const { thread } = callerChat(raw);
      await host.run({
        type: "thread.show",
        threadId: thread.threadId,
        messageId: host.newId(),
        visual: {
          kind: "html",
          title: input.title,
          html: input.html,
          ...(input.height ? { height: input.height } : {}),
          shownAt: now().toISOString(),
        },
      });
      return { output: SHOWN };
    },
    showimage: async (raw) => {
      const input = parse("showimage", raw);
      const { thread, folder } = callerChat(raw);
      const file = isAbsolute(input.path) ? input.path : resolve(input.cwd ?? folder, input.path);
      const mimeType = IMAGE_TYPES[extname(file).toLowerCase()];
      if (!mimeType)
        throw new BrowserControlError("show_image takes .png, .jpg, .jpeg, .gif, .webp, or .svg files.", 400);
      const size = await fileSize(file);
      if (size === undefined) throw new BrowserControlError(`There is no file at ${file}.`, 404);
      if (size === 0) throw new BrowserControlError(`${file} is empty.`, 400);
      if (size > MAX_SHOWN_IMAGE_BYTES)
        throw new BrowserControlError(`${file} is over 10 MB. Save a smaller version and show that.`, 400);
      const name = file.split(/[\\/]/u).at(-1) ?? "image";
      await host.run({
        type: "thread.show",
        threadId: thread.threadId,
        messageId: host.newId(),
        visual: {
          kind: "image",
          ...(input.caption ? { caption: input.caption } : {}),
          shownAt: now().toISOString(),
        },
        // ZLI keeps its own copy, so the picture stays in the chat if the file moves.
        image: { name: name.slice(0, 255), mimeType, dataBase64: (await read(file)).toString("base64") },
      });
      return { output: SHOWN };
    },
  };
}
