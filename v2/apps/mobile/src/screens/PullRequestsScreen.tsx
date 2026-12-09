import type { PullRequestInfo, PullRequestStatusResult, WorktreeProjection } from "@zli-v2/contracts";
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { Alert, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useLink, useLinkSnapshot } from "../LinkContext.js";
import { sendCommand } from "../lib/launch.js";
import { type PullRequestRead, pullRequestWorktrees, readPullRequest, timeAgo } from "../lib/pullRequests.js";
import type { Tone } from "../lib/views.js";
import { useNavigation } from "../navigation.js";
import { radius, space, type, usePalette } from "../theme.js";
import { CheckTicks } from "../ui/CheckTicks.js";
import { Button, EmptyState, Header, Segmented, Tappable } from "../ui/components.js";
import { Icon } from "../ui/Icon.js";
import { ConnectionBanner } from "./ConnectionBanner.js";

type Filter = "all" | "open" | "merged" | "closed";

type Row = { worktree: WorktreeProjection; status: PullRequestStatusResult; pullRequest: PullRequestInfo };
type Ready = { worktree: WorktreeProjection; status: PullRequestStatusResult; ahead: number };

/** Where a pull request stands, as the desktop's list words and colors it. `worded` states show their word. */
function standing(pullRequest: PullRequestInfo): { label: string; tone: Tone; worded: boolean; rank: number } {
  if (pullRequest.state === "MERGED") return { label: "Merged", tone: "blue", worded: false, rank: 4 };
  if (pullRequest.state === "CLOSED") return { label: "Closed", tone: "neutral", worded: false, rank: 4 };
  const checks = pullRequest.checks ?? [];
  if (checks.some((check) => check.state === "failed")) {
    return { label: "Checks failed", tone: "red", worded: true, rank: 0 };
  }
  if (checks.some((check) => check.state === "pending")) {
    return { label: "Checks running", tone: "amber", worded: false, rank: 1 };
  }
  if (pullRequest.isDraft) return { label: "Draft", tone: "neutral", worded: true, rank: 3 };
  if (pullRequest.reviewDecision === "APPROVED") return { label: "Approved", tone: "green", worded: true, rank: 2 };
  return { label: "Open", tone: "green", worded: false, rank: 2 };
}

function inFilter(pullRequest: PullRequestInfo, filter: Filter): boolean {
  if (filter === "all") return true;
  if (filter === "open") return pullRequest.state === "OPEN";
  return pullRequest.state === (filter === "merged" ? "MERGED" : "CLOSED");
}

const byUpdate = (left: Row, right: Row) =>
  Date.parse(right.pullRequest.updatedAt ?? "") - Date.parse(left.pullRequest.updatedAt ?? "") || 0;

/**
 * The pull requests of every branch, as the desktop's list shows them: a filter, then Open and Merged and closed,
 * each row a tinted tile, the title and age, and a line with what stands out, the number, the project, and the
 * checks. Branches with commits and no pull request yet come last, with a way to open one.
 */
export function PullRequestsScreen() {
  const link = useLink();
  const snapshot = useLinkSnapshot();
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const online = snapshot.state.kind === "online";
  const worktrees = useMemo(() => pullRequestWorktrees(snapshot.projection), [snapshot.projection]);
  const ids = worktrees.map((worktree) => worktree.worktreeId).join(",");
  const [reads, setReads] = useState<Record<string, PullRequestRead>>({});
  const [reading, setReading] = useState(false);
  const [filter, setFilter] = useState<Filter>("all");

  const read = useCallback(async () => {
    if (!online) return;
    setReading(true);
    const entries = await Promise.all(
      ids
        .split(",")
        .filter(Boolean)
        .map(async (worktreeId) => [worktreeId, await readPullRequest(link, worktreeId)] as const),
    );
    setReads(Object.fromEntries(entries));
    setReading(false);
  }, [link, ids, online]);

  useEffect(() => {
    void read();
  }, [read]);

  const projectName = (worktree: WorktreeProjection) =>
    snapshot.projection?.projects.find((project) => project.projectId === worktree.projectId)?.name;

  const rows: Row[] = [];
  const ready: Ready[] = [];
  const failures: string[] = [];
  for (const worktree of worktrees) {
    const entry = reads[worktree.worktreeId];
    if (entry?.kind === "failed") failures.push(entry.message);
    if (entry?.kind !== "loaded") continue;
    const pullRequest = entry.status.pullRequest;
    if (pullRequest) rows.push({ worktree, status: entry.status, pullRequest });
    else if (!entry.status.problem && (entry.status.commitsAhead ?? 0) > 0) {
      ready.push({ worktree, status: entry.status, ahead: entry.status.commitsAhead ?? 0 });
    }
  }
  const shown = rows.filter((row) => inFilter(row.pullRequest, filter));
  const open = shown.filter((row) => row.pullRequest.state === "OPEN").sort(byUpdate);
  const done = shown.filter((row) => row.pullRequest.state !== "OPEN").sort(byUpdate);
  const loaded = Object.keys(reads).length > 0;

  return (
    <View style={local.screen}>
      <Header large title="Pull requests" />
      <ConnectionBanner />
      {!snapshot.projection || (!loaded && online && worktrees.length > 0) ? (
        <EmptyState busy title="Looking for pull requests" />
      ) : worktrees.length === 0 ? (
        <EmptyState
          icon="pullRequest"
          title="No branches to show"
          message="Projects with Git show each branch's pull request here."
        />
      ) : (
        <ScrollView
          contentContainerStyle={[local.content, { paddingBottom: insets.bottom + space.xxl }]}
          refreshControl={
            <RefreshControl
              refreshing={reading}
              onRefresh={() => void read()}
              tintColor={palette.muted}
              colors={[palette.accent]}
              progressBackgroundColor={palette.raised}
            />
          }
        >
          {rows.length > 0 ? (
            <View style={local.filter}>
              <Segmented<Filter>
                label="Show pull requests"
                value={filter}
                onChange={setFilter}
                options={[
                  { value: "all", label: "All" },
                  { value: "open", label: "Open" },
                  { value: "merged", label: "Merged" },
                  { value: "closed", label: "Closed" },
                ]}
              />
            </View>
          ) : null}
          {rows.length === 0 && ready.length === 0 ? (
            <Text style={[local.empty, { color: palette.dim }]}>
              {failures[0] ??
                (online
                  ? "No pull requests yet. When an agent or a buddy opens one from its branch, it shows here."
                  : "Offline. Pull requests are read through the desktop.")}
            </Text>
          ) : null}
          {rows.length > 0 && shown.length === 0 ? (
            <Text style={[local.empty, { color: palette.dim }]}>{`No ${filter} pull requests.`}</Text>
          ) : null}
          {open.length > 0 ? (
            <Group label="Open" count={open.length}>
              {open.map((row) => (
                <PullRow key={row.worktree.worktreeId} row={row} project={projectName(row.worktree)} />
              ))}
            </Group>
          ) : null}
          {done.length > 0 ? (
            <Group label="Merged and closed" count={done.length}>
              {done.map((row) => (
                <PullRow key={row.worktree.worktreeId} row={row} project={projectName(row.worktree)} />
              ))}
            </Group>
          ) : null}
          {ready.length > 0 && (filter === "all" || filter === "open") ? (
            <Group label="Ready to open" count={ready.length}>
              {ready.map((entry) => (
                <ReadyRow
                  key={entry.worktree.worktreeId}
                  entry={entry}
                  project={projectName(entry.worktree)}
                  online={online}
                  onOpened={() => void read()}
                />
              ))}
            </Group>
          ) : null}
        </ScrollView>
      )}
    </View>
  );
}

function Group({ label, count, children }: { label: string; count: number; children: ReactNode }) {
  const palette = usePalette();
  return (
    <View style={local.group}>
      <Text accessibilityRole="header" style={[local.heading, { color: palette.dim }]}>
        {label}
        <Text style={local.headingCount}>{`  ${count}`}</Text>
      </Text>
      <View style={local.rows}>{children}</View>
    </View>
  );
}

function PullRow({ row, project }: { row: Row; project: string | undefined }) {
  const navigation = useNavigation();
  const palette = usePalette();
  const { pullRequest, worktree } = row;
  const state = standing(pullRequest);
  const tone = palette.tones[state.tone];
  const checks = pullRequest.state === "CLOSED" ? [] : (pullRequest.checks ?? []);
  const passed = checks.filter((check) => check.state === "passed").length;
  const title = pullRequest.title ?? worktree.branch;
  const age = timeAgo(pullRequest.updatedAt)?.replace(" ago", "");
  return (
    <Tappable
      accessibilityRole="button"
      accessibilityLabel={[
        title,
        state.label,
        `number ${pullRequest.number}`,
        project,
        checks.length > 0 ? `${passed} of ${checks.length} checks passed` : undefined,
      ]
        .filter(Boolean)
        .join(", ")}
      accessibilityHint="Shows its summary, checks and code"
      onPress={() => navigation.push({ name: "pull", worktreeId: worktree.worktreeId })}
      focusRadius={radius.md}
      style={({ pressed }) => [local.row, pressed ? { backgroundColor: palette.raised } : null]}
    >
      <View style={[local.tile, { backgroundColor: tone.soft }]}>
        <Icon
          name={pullRequest.state === "MERGED" ? "merge" : "pullRequest"}
          size={17}
          color={tone.ink}
          strokeWidth={2}
        />
      </View>
      <View style={local.text}>
        <View style={local.titleLine}>
          <Text style={[local.title, { color: palette.text }]} numberOfLines={1}>
            {title}
          </Text>
          {age ? <Text style={[local.time, { color: palette.dim }]}>{age}</Text> : null}
        </View>
        <View style={local.meta}>
          {state.worded ? <Text style={[local.word, { color: tone.ink }]}>{state.label}</Text> : null}
          <Text style={[local.metaText, { color: palette.dim }]}>{`#${pullRequest.number}`}</Text>
          {project ? (
            <Text style={[local.metaText, local.project, { color: palette.dim }]} numberOfLines={1}>
              {project}
            </Text>
          ) : null}
          {checks.length > 0 ? (
            <View style={local.checks}>
              <View style={local.ticks}>
                <CheckTicks checks={checks} height={9} />
              </View>
              <Text style={[local.metaText, { color: palette.dim }]}>{`${passed}/${checks.length}`}</Text>
            </View>
          ) : null}
        </View>
      </View>
    </Tappable>
  );
}

/** A branch with commits and no pull request: what it is, and the two ways to open one. */
function ReadyRow({
  entry,
  project,
  online,
  onOpened,
}: {
  entry: Ready;
  project: string | undefined;
  online: boolean;
  onOpened: () => void;
}) {
  const link = useLink();
  const palette = usePalette();
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string>();
  const { status, worktree, ahead } = entry;
  const noun = status.forge?.requestNoun ?? "pull request";
  const blocked = status.uncommittedFiles > 0;

  const open = (draft: boolean) => {
    Alert.alert(
      `Open a ${draft ? "draft " : ""}${noun}?`,
      `${status.defaults.title}\n\n${worktree.branch} into ${status.defaults.base}`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Open",
          onPress: async () => {
            setOpening(true);
            setError(undefined);
            const outcome = await sendCommand(
              link,
              {
                type: "review.pr.create",
                worktreeId: worktree.worktreeId,
                title: status.defaults.title,
                body: status.defaults.body,
                base: status.defaults.base,
                draft,
              },
              `The ${noun} could not be opened.`,
            );
            setOpening(false);
            if (outcome.ok) onOpened();
            else setError(outcome.error);
          },
        },
      ],
    );
  };

  return (
    <View style={local.ready}>
      <View style={local.readyHead}>
        <View style={[local.tile, { backgroundColor: palette.well }]}>
          <Icon name="branch" size={17} color={palette.muted} strokeWidth={2} />
        </View>
        <View style={local.text}>
          <Text style={[local.branch, { color: palette.text }]} numberOfLines={1}>
            {worktree.branch}
          </Text>
          <Text style={[local.metaText, { color: palette.dim }]} numberOfLines={1}>
            {blocked
              ? `${status.uncommittedFiles} uncommitted ${status.uncommittedFiles === 1 ? "file" : "files"}. Commit them in Changes first.`
              : `${ahead} ${ahead === 1 ? "commit" : "commits"} ahead of ${status.defaults.base}${project ? ` · ${project}` : ""}`}
          </Text>
        </View>
      </View>
      {error ? <Text style={[local.metaText, { color: palette.tones.red.ink }]}>{error}</Text> : null}
      {blocked ? null : (
        <View style={local.actions}>
          <Button
            label={`Open ${noun}`}
            variant="primary"
            busy={opening}
            disabled={!online}
            onPress={() => open(false)}
          />
          <Button label="Draft" disabled={!online || opening} onPress={() => open(true)} />
        </View>
      )}
    </View>
  );
}

const local = StyleSheet.create({
  screen: { flex: 1 },
  content: { paddingHorizontal: space.md, paddingTop: space.xs, gap: space.md },
  filter: { paddingHorizontal: space.xs },
  empty: { ...type.footnote, paddingHorizontal: space.sm, paddingTop: space.sm },
  group: { gap: 2 },
  heading: { ...type.caption, fontWeight: "600", paddingHorizontal: space.sm + 2, paddingVertical: space.xs },
  headingCount: { fontWeight: "400", fontVariant: ["tabular-nums"] },
  rows: { gap: 1 },
  row: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: space.md,
    paddingHorizontal: space.sm + 2,
    paddingVertical: space.sm + 2,
    borderRadius: radius.md,
  },
  tile: { width: 38, height: 38, borderRadius: 11, alignItems: "center", justifyContent: "center" },
  text: { flex: 1, minWidth: 0, gap: 3, paddingTop: 1 },
  titleLine: { flexDirection: "row", alignItems: "baseline", gap: space.sm },
  title: { ...type.footnote, fontWeight: "600", flex: 1 },
  time: { fontSize: 11, lineHeight: 14, fontVariant: ["tabular-nums"] },
  meta: { flexDirection: "row", alignItems: "center", gap: space.sm, minWidth: 0 },
  word: { ...type.caption, fontWeight: "600" },
  metaText: { ...type.caption, fontVariant: ["tabular-nums"] },
  project: { flexShrink: 1 },
  checks: { flexDirection: "row", alignItems: "center", gap: 5, marginLeft: "auto" },
  ticks: { width: 54 },
  ready: { gap: space.sm, paddingHorizontal: space.sm + 2, paddingVertical: space.sm + 2 },
  readyHead: { flexDirection: "row", alignItems: "center", gap: space.md },
  branch: { ...type.footnote, fontWeight: "600" },
  actions: { flexDirection: "row", gap: space.sm, paddingLeft: 38 + space.md },
});
