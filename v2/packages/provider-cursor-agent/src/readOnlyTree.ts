import type { FileSystem, LocalSendOptions } from "@cursor/sdk";

/** The reads a read-only chat needs. ZLI's FileService has them, and keeps them inside the project folder. */
export type ProjectFiles = {
  list(root: string): Promise<{ files: readonly { path: string; status?: string | undefined }[] }>;
  read(root: string, path: string): Promise<{ content?: string | undefined; binary: boolean }>;
  readData(root: string, path: string): Promise<{ dataBase64: string }>;
  /** Listed names `.cursorignore` hides from Cursor's agents. */
  cursorIgnored(root: string): Promise<readonly string[]>;
  /** The file each path really opens, or undefined when an agent may not read it. Asked before every read. */
  cursorVisible(root: string, paths: readonly string[]): Promise<readonly (string | undefined)[]>;
};

const GREP_BATCH = 100;

/** The project's own path the way the SDK writes paths: from `/`, with forward slashes, on Windows too. */
function projectPath(root: string): string {
  const path = `/${root.replaceAll("\\", "/").replace(/^\/+|\/+$/gu, "")}`;
  // The SDK keeps /tmp for itself, so a project there is shown at the root instead.
  return /^\/tmp(\/|$)/u.test(path) ? "/" : path;
}

/**
 * What keeps a read-only chat from changing anything. Given a tree, the SDK runs its file tools on it, and replaces every tool that
 * would reach the computer, such as the shells, with one that refuses. This tree has the project's files and refuses
 * every change. The SDK's fetch tool stays, so onlyCursorNetwork holds that. The chat's tool list is not enough: it only asks Cursor's server, and the SDK runs what the server sends.
 */
export function readOnlyTree(
  files: ProjectFiles,
  root: string,
): Pick<LocalSendOptions, "fs" | "reportedWorkspacePath"> {
  const workspace = projectPath(root);
  const base = workspace === "/" ? "/" : `${workspace}/`;
  return {
    reportedWorkspacePath: workspace,
    // Called once for each message, so a chat sees files as they are when it is asked.
    fs: async () => {
      const { FileNotFoundError, readOnlyFs, tempFs } = await import("@cursor/sdk");
      const [listed, ignored] = await Promise.all([files.list(root), files.cursorIgnored(root)]);
      const hidden = new Set(ignored);
      const shown = listed.files.filter(({ path, status }) => status !== "deleted" && !hidden.has(path));
      // A tree of the names alone, so the SDK's own listing and glob rules apply.
      const names = tempFs(Object.fromEntries(shown.map(({ path }) => [base + path, ""])));

      const visible = (paths: readonly string[]) =>
        files.cursorVisible(
          root,
          // A path outside the project becomes one that is refused.
          paths.map((path) => (path.startsWith(base) ? path.slice(base.length) : "")),
        );
      const read = async (path: string): Promise<string | Uint8Array> => {
        const [real] = await visible([path]);
        if (!real) throw new FileNotFoundError(path);
        const file = await files.read(root, real);
        if (file.content !== undefined) return file.content;
        if (!file.binary) throw new Error(`${path} is too large to read.`);
        return Buffer.from((await files.readData(root, real)).dataBase64, "base64");
      };
      // Files Git ignores are not listed or searched, but can be read by name.
      const stat: FileSystem["stat"] = async (path) => {
        const known = await names.stat(path);
        if (known.kind !== "missing") return known;
        return read(path).then(
          () => ({ kind: "file" }),
          () => known,
        );
      };
      const grep: FileSystem["grep"] = async function* (query) {
        const paths: string[] = [];
        for await (const entry of names.list(query.path, { excludes: query.excludes ?? [] })) paths.push(entry.path);
        if (paths.length === 0 && query.path) paths.push(query.path);
        let left = query.maxResults ?? Number.POSITIVE_INFINITY;
        for (let start = 0; start < paths.length && left > 0; start += GREP_BATCH) {
          const batch = paths.slice(start, start + GREP_BATCH);
          const real = await visible(batch);
          const contents = await Promise.all(
            batch.map(async (path, index) => {
              const file = real[index];
              const text = file ? (await files.read(root, file).catch(() => undefined))?.content : undefined;
              return [path, text ?? ""] as const;
            }),
          );
          for await (const match of tempFs(Object.fromEntries(contents)).grep(query)) {
            yield match;
            left -= 1;
            if (left <= 0) return;
          }
        }
      };
      return readOnlyFs({ ...names, stat, read, grep });
    },
  };
}
