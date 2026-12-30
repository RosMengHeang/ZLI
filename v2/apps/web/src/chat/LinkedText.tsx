import type { ReactNode } from "react";

import { trimUrl, WebLink } from "./Markdown.js";

const URL_IN_TEXT = /https?:\/\/[^\s<>`]+/giu;

export type LinkSpan = { start: number; end: number; url: string };

/** Where the text has web addresses. */
export function linkSpans(text: string): LinkSpan[] {
  return Array.from(text.matchAll(URL_IN_TEXT), (match) => {
    const url = trimUrl(match[0]);
    return { start: match.index, end: match.index + url.length, url };
  }).filter((span) => URL.canParse(span.url));
}

/** Text as the person typed it, with its web addresses as links. */
export function linkedText(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let last = 0;
  for (const { start, end, url } of linkSpans(text)) {
    if (start > last) nodes.push(text.slice(last, start));
    nodes.push(
      <WebLink key={start} href={url}>
        {url}
      </WebLink>,
    );
    last = end;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}
