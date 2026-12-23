import { renderMarkdown } from "../files/markdown.js";

export interface ReleaseChange {
  /** Sanitized HTML of the change's title. */
  html: string;
  pullRequest?: { number: string; url: string; author: string };
}

export interface ReleaseNotes {
  improvements: ReleaseChange[];
  fixes: ReleaseChange[];
  /** Sanitized HTML of everything outside GitHub's generated list, such as notes written by hand. */
  rest: string;
}

const CREDIT = /\s+by @([\w-]+(?:\[bot\])?) in \S+\s*$/u;
const PULL_REQUEST = /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/(\d+)$/u;
const COMMIT_PREFIX = /^(feat|fix|perf|refactor|chore|docs|style|test|build|ci)(?:\([^)]*\))?!?:\s+/iu;

/** Removes the text between two offsets of the element, keeping the markup around it. */
function cutText(element: Element, start: number, end: number): void {
  const walker = element.ownerDocument.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  let offset = 0;
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const { length } = node;
    const from = Math.max(start - offset, 0);
    const to = Math.min(end - offset, length);
    if (from < to) node.deleteData(from, to - from);
    offset += length;
  }
}

function readChange(item: Element): { change: ReleaseChange; isFix: boolean } {
  const link = [...item.querySelectorAll("a[href]")].at(-1);
  const url = link?.getAttribute("href") ?? "";
  const number = PULL_REQUEST.exec(url)?.[1];
  const text = item.textContent ?? "";
  const credit = number ? CREDIT.exec(text) : null;
  if (credit) {
    cutText(item, credit.index, text.length);
    for (const anchor of item.querySelectorAll("a")) if (!anchor.textContent) anchor.remove();
  }

  const prefix = COMMIT_PREFIX.exec(item.textContent ?? "");
  if (prefix) {
    cutText(item, 0, prefix[0].length);
    const first = item.firstChild;
    if (first?.nodeType === Node.TEXT_NODE && first.nodeValue) {
      first.nodeValue = first.nodeValue.charAt(0).toUpperCase() + first.nodeValue.slice(1);
    }
  }

  return {
    change: {
      html: item.innerHTML.trim(),
      ...(credit?.[1] && number ? { pullRequest: { number, url, author: credit[1] } } : {}),
    },
    isFix: prefix?.[1]?.toLowerCase() === "fix" || /^fix(?:es|ed)?\b/iu.test(item.textContent ?? ""),
  };
}

/**
 * Splits release notes into the changes GitHub generated from pull requests and everything else.
 * GitHub sends Markdown or HTML; both read the same once rendered.
 */
export function readReleaseNotes(notes: string): ReleaseNotes {
  const { body } = new DOMParser().parseFromString(renderMarkdown(notes), "text/html");
  const improvements: ReleaseChange[] = [];
  const fixes: ReleaseChange[] = [];

  for (const heading of body.querySelectorAll(":scope > h2")) {
    const list = heading.nextElementSibling;
    if (!/^what['’]s changed$/iu.test(heading.textContent?.trim() ?? "") || list?.tagName !== "UL") continue;
    for (const item of list.children) {
      const { change, isFix } = readChange(item);
      (isFix ? fixes : improvements).push(change);
    }
    heading.remove();
    list.remove();
  }
  // The footer's GitHub button leads to the same comparison.
  for (const paragraph of body.querySelectorAll(":scope > p")) {
    if (/^full changelog:/iu.test(paragraph.textContent?.trim() ?? "")) paragraph.remove();
  }

  return { improvements, fixes, rest: body.innerHTML.trim() };
}
