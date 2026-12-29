import { splitAttachedContext } from "./attachedContext.js";
import { splitAttachedFiles } from "./attachedFiles.js";

/** A code fence, such as the ones that carry lines picked in the editor. */
const FENCE = /^(`{3,}|~{3,})[^\n]*\n(?:[^\n]*\n)*?\1[`~]*[^\S\n]*$/gmu;

/** What the person wrote in a message, without the files, sections, and code that came along with it. */
export function authoredText(text: string): string {
  return splitAttachedContext(splitAttachedFiles(text).text).body.replace(FENCE, "");
}
