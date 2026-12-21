import type { PullRequestInfo } from "@zli-v2/contracts";
import { useEffect, useState } from "react";
import { StyleSheet, Text, View } from "react-native";

import { useLink } from "../LinkContext.js";
import { readPullRequest } from "../lib/pullRequests.js";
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

/** A worktree's pull request, from the cache when it is fresh and read from the desktop when it is not. */
export function useWorktreePullRequest(worktreeId: string | undefined, online: boolean): PullRequestInfo | undefined {
  const link = useLink();
  const [pullRequest, setPullRequest] = useState<PullRequestInfo | undefined>(
    worktreeId ? cache.get(worktreeId)?.pullRequest : undefined,
  );
  useEffect(() => {
    if (!worktreeId || !online) return undefined;
    const known = cache.get(worktreeId);
    if (known && Date.now() - known.at < FRESH) {
      setPullRequest(known.pullRequest);
      return undefined;
    }
    let live = true;
    void readPullRequest(link, worktreeId).then((read) => {
      if (read.kind !== "loaded") return;
      cache.set(worktreeId, { at: Date.now(), pullRequest: read.status.pullRequest });
      for (const listener of listeners) listener();
      if (live) setPullRequest(read.status.pullRequest);
    });
    return () => {
      live = false;
    };
  }, [link, worktreeId, online]);
  return pullRequest;
}

/** "owner/repo #12" from a pull request link. */
export function pullLabel(url: string): string {
  const parts = url.split("/");
  return `${parts[3] ?? ""}/${parts[4] ?? ""} #${parts[6] ?? ""}`;
}

/**
 * A pull request as a small chip in its state's color (green open, blue merged, gray closed), with "+2" stacked on it
 * when there are more. Without `onPress` it only shows.
 */
export function PullBadge({
  pullRequest,
  firstLink,
  more = 0,
  onPress,
}: {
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
      <View style={[local.chip, { backgroundColor: tone.soft }]} accessible accessibilityLabel={label}>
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
    borderRadius: 11,
  },
  text: { ...type.caption, fontWeight: "600", fontVariant: ["tabular-nums"], paddingRight: 3 },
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
