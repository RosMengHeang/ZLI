import { splitAttachedContext } from "./attachedContext.js";
import { splitAttachedFiles } from "./attachedFiles.js";

/** What the person wrote in a message, without the files, sections, and code that came along with it. */
export function authoredText(text: string): string {
  return withoutFences(splitAttachedContext(splitAttachedFiles(text).text).body);
}

/** Markdown's rules: a fence ends at one of the same kind that is at least as long, or with the text. */
function withoutFences(text: string): string {
  let open: string | undefined;
  return text
    .split("\n")
    .filter((line) => {
      const [, fence, rest = ""] = /^ {0,3}(`{3,}|~{3,})(.*)$/su.exec(line) ?? [];
      if (open !== undefined) {
        if (fence?.startsWith(open) && !rest.trim()) open = undefined;
        return false;
      }
      if (!fence || (fence.startsWith("`") && rest.includes("`"))) return true;
      open = fence;
      return false;
    })
    .join("\n");
}
