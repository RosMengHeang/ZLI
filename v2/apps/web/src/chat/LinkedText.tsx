import { type ReactNode, useEffect, useState } from "react";

import { trimUrl, WebLink } from "./Markdown.js";
import { hostOf, linkLabel, SiteIcon, useOpenWebLink } from "./Sources.js";

const URL_IN_TEXT = /https?:\/\/[^\s<>`]+/giu;
const MAX_LINK_CHIPS = 6;
/** Long enough that an address typed by hand is whole before its site's icon is asked for. */
const SETTLE_MS = 400;

/** Text as the person typed it, with its web addresses as links. */
export function linkedText(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(URL_IN_TEXT)) {
    const url = trimUrl(match[0]);
    if (!URL.canParse(url)) continue;
    const start = match.index;
    if (start > last) nodes.push(text.slice(last, start));
    nodes.push(
      <WebLink key={start} href={url}>
        {url}
      </WebLink>,
    );
    last = start + url.length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

/** Each web address in the text once, in order. */
export function webLinks(text: string): string[] {
  const urls = Array.from(text.matchAll(URL_IN_TEXT), (match) => trimUrl(match[0]));
  return [...new Set(urls)].filter((url) => URL.canParse(url)).slice(0, MAX_LINK_CHIPS);
}

/** The links in an unsent message, as chips above the box, since the box itself holds plain text only. */
export function ComposerLinks({ text }: { text: string }) {
  const open = useOpenWebLink();
  const current = webLinks(text).join("\n");
  const [settled, setSettled] = useState(current);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(current), current ? SETTLE_MS : 0);
    return () => clearTimeout(timer);
  }, [current]);
  if (!current || !settled) return null;
  return (
    <ul className="composer-chips" aria-label="Links in this message">
      {settled.split("\n").map((url) => (
        <li className="composer-chip is-web" key={url} title={url}>
          <SiteIcon host={hostOf(url)} />
          <button type="button" className="composer-chip-label composer-chip-button" onClick={() => open(url)}>
            {linkLabel(url)
              .replace(/^https?:\/\/(?:www\.)?/iu, "")
              .replace(/\/$/u, "")}
          </button>
        </li>
      ))}
    </ul>
  );
}
