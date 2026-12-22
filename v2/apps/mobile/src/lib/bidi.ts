const RIGHT_TO_LEFT = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u;
const FORCE_LEFT_TO_RIGHT = "\u202D";
const END = "\u202C";

/**
 * A command or path drawn in the order it is stored. Right-to-left names would otherwise swap places, such as the
 * source and target of a copy. Each line is forced on its own, since a line break ends it, and text without such
 * letters is left as it is, so copying it gives exactly the command.
 */
export function storedOrder(text: string): string {
  if (!RIGHT_TO_LEFT.test(text)) return text;
  return text
    .split("\n")
    .map((line) => `${FORCE_LEFT_TO_RIGHT}${line}${END}`)
    .join("\n");
}
