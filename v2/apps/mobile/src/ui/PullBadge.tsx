import type { PullRequestInfo } from "@zli-v2/contracts";
import { useEffect, useState, useSyncExternalStore } from "react";
import { StyleSheet, Text, View } from "react-native";

import { useLink, useMachine } from "../LinkContext.js";
import type { RemoteLink } from "../lib/link.js";
import { lookupPullRequests, readPullRequest } from "../lib/pullRequests.js";
import { radius, type, usePalette } from "../theme.js";
import { Tappable } from "./components.js";
import { Icon } from "./Icon.js";

/** Pull requests read per worktree, kept a minute so a list and the chat it opens share one read. */
const cache = new Map<string, { at: number; pullRequest: PullRequestInfo | undefined }>();
const listeners = new Set<() => void>();
const FRESH = 60_000;

function readCachedStates(): Readonly<Record<string, PullRequestInfo["state"] | undefined>> {
  const out: Record<string, PullRequestInfo["state"] | undefined> = {};
  for (const [worktreeId, entry] of cache.entries()) {
    if (entry.pullRequest) out[worktreeId] = entry.pullRequest.state;
  }
  return out;
}

/** Reactive map of cached pull request states by worktree id, updated whenever any row loads a PR. */
export function useCachedPullRequestStates(): Readonly<Record<string, PullRequestInfo["state"] | undefined>> {
  const [states, setStates] = useState(readCachedStates);
  useEffect(() => {
    const sync = () => setStates(readCachedStates());
    listeners.add(sync);
    sync();
    return () => {
      listeners.delete(sync);
    };
  }, []);
  return states;
}

const reading = new Set<string>();

/** Reads a worktree's pull request into the cache once, however many rows show that worktree. */
function refresh(link: RemoteLink, worktreeId: string): void {
  const known = cache.get(worktreeId);
  if (reading.has(worktreeId) || (known && Date.now() - known.at < FRESH)) return;
  reading.add(worktreeId);
  void readPullRequest(link, worktreeId)
    .then((read) => {
      if (read.kind !== "loaded") return;
      cache.set(worktreeId, { at: Date.now(), pullRequest: read.status.pullRequest });
      for (const listener of listeners) listener();
    })
    .finally(() => reading.delete(worktreeId));
}

function follow(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** A worktree's pull request, from the cache when it is fresh and read from the desktop when it is not. */
export function useWorktreePullRequest(worktreeId: string | undefined, online: boolean): PullRequestInfo | undefined {
  const link = useLink();
  // Pull requests are read by the desktop that has the files, and another machine does not let a phone ask.
  const elsewhere = useMachine() !== undefined;
  useEffect(() => {
    if (worktreeId && online && !elsewhere) refresh(link, worktreeId);
  }, [link, worktreeId, online, elsewhere]);
  return useSyncExternalStore(follow, () => (worktreeId ? cache.get(worktreeId)?.pullRequest : undefined));
}

export type ChatLink = { url: string; pullRequest?: PullRequestInfo | undefined };

/**
 * The pull requests a chat's replies link to, without the ones of other projects an agent only read about. Until the
 * desktop answers there are none; when it cannot answer, every link counts.
 */
export function useProjectPullRequests(
  worktreeId: string | undefined,
  links: readonly string[],
  online: boolean,
): readonly ChatLink[] {
  const link = useLink();
  const elsewhere = useMachine() !== undefined;
  const [found, setFound] = useState<readonly ChatLink[]>([]);
  const key = links.join(" ");
  useEffect(() => {
    if (elsewhere) return setFound((before) => (before.length === 0 ? before : []));
    const urls = key ? key.split(" ") : [];
    if (!worktreeId || !online || urls.length === 0) return setFound(urls.map((url) => ({ url })));
    let current = true;
    void lookupPullRequests(link, worktreeId, urls).then((pullRequests) => {
      if (!current) return;
      setFound(
        pullRequests
          ? pullRequests.map((pullRequest) => ({ url: pullRequest.url, pullRequest }))
          : urls.map((url) => ({ url })),
      );
    });
    return () => {
      current = false;
    };
  }, [link, worktreeId, key, online, elsewhere]);
  return found;
}

/** "owner/repo #12" from a pull request link. */
export function pullLabel(url: string): string {
  const parts = url.split("/");
  return `${parts[3] ?? ""}/${parts[4] ?? ""} #${parts[6] ?? ""}`;
}

/**
 * A pull request as a small chip in its state's color (green open, blue merged, gray closed), with "+2" stacked on it
 * when there are more. Without `onPress` it only shows, and `plain` leaves out the chip for a line of text.
 */
export function PullBadge({
  pullRequest,
  firstLink,
  more = 0,
  plain = false,
  onPress,
}: {
  plain?: boolean;
  pullRequest: PullRequestInfo | undefined;
  firstLink?: string | undefined;
  more?: number;
  onPress?: (() => void) | undefined;
}) {
  const palette = usePalette();
  const number = pullRequest ? pullRequest.number : Number(firstLink?.split("/")[6] ?? 0);
  const tone =
    !pullRequest || pullRequest.state === "OPEN"
      ? palette.tones.green
      : pullRequest.state === "MERGED"
        ? palette.tones.blue
        : palette.tones.neutral;
  const label = `Pull request ${number}${more > 0 ? ` and ${more} more` : ""}`;
  const body = (
    <>
      <Icon
        name={pullRequest?.state === "MERGED" ? "merge" : "pullRequest"}
        size={12}
        color={tone.ink}
        strokeWidth={2}
      />
      <Text style={[local.text, { color: tone.ink }]}>{`#${number}`}</Text>
      {more > 0 ? (
        <View style={[local.stack, { backgroundColor: tone.ink }]}>
          <Text style={[local.stackText, { color: palette.surface }]}>{`+${more}`}</Text>
        </View>
      ) : null}
    </>
  );
  if (!onPress) {
    return (
      <View
        style={plain ? local.plain : [local.chip, { backgroundColor: tone.soft }]}
        accessible
        accessibilityLabel={label}
      >
        {body}
      </View>
    );
  }
  return (
    <Tappable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      hitSlop={8}
      focusRadius={radius.round}
      style={({ pressed }) => [local.chip, { backgroundColor: tone.soft, opacity: pressed ? 0.7 : 1 }]}
    >
      {body}
    </Tappable>
  );
}

const local = StyleSheet.create({
  chip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    height: 22,
    paddingLeft: 7,
    paddingRight: 4,
    borderRadius: radius.round,
  },
  plain: { flexDirection: "row", alignItems: "center", gap: 3, marginRight: -3 },
  text: { ...type.caption, fontWeight: "500", fontVariant: ["tabular-nums"], paddingRight: 3 },
  stack: {
    minWidth: 18,
    height: 16,
    paddingHorizontal: 4,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  stackText: { fontSize: 10, lineHeight: 12, fontWeight: "700", fontVariant: ["tabular-nums"] },
});
