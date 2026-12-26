import type { ThreadActivityProjection, ThreadActivitySource } from "@zli-v2/contracts";

export type Source = ThreadActivitySource;

/** A source the reply links to, numbered in the order the turn found it. */
export type Citation = Source & { number: number; host: string };

/** The site a page is on, without the "www." most sites put in front. */
export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./u, "");
  } catch {
    return url;
  }
}

/** One form of an address for matching a reply's link to a source: no fragment, no trailing slash. */
export function sourceKey(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    return parsed.toString().replace(/\/$/u, "");
  } catch {
    return url.replace(/#.*$/u, "").replace(/\/$/u, "");
  }
}

/** Every page a turn's web steps looked at, each once, in the order they came up. */
export function turnSources(activities: readonly ThreadActivityProjection[]): Source[] {
  const seen = new Set<string>();
  const sources: Source[] = [];
  for (const activity of activities) {
    if (activity.kind !== "web") continue;
    for (const source of activity.urls ?? []) {
      const key = sourceKey(source.url);
      if (seen.has(key)) continue;
      seen.add(key);
      sources.push(source);
    }
  }
  return sources;
}

export function citationsFor(sources: readonly Source[]): ReadonlyMap<string, Citation> {
  return new Map(
    sources.map((source, index) => [sourceKey(source.url), { ...source, number: index + 1, host: hostOf(source.url) }]),
  );
}

/** A host only this computer or network knows. Its name is never sent to the icon service. */
export function isPrivateHost(host: string): boolean {
  return (
    !host.includes(".") ||
    host.includes(":") ||
    /^[\d.]+$/u.test(host) ||
    /\.(?:local|localhost|internal|intranet|corp|home|lan|test|arpa)$/iu.test(host)
  );
}
