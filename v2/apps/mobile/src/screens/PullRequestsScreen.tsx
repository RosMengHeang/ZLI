import type { PullRequestInfo, PullRequestStatusResult, WorktreeProjection } from "@zli-v2/contracts";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Alert, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useLink, useQuietSnapshot } from "../LinkContext.js";
import { sendCommand } from "../lib/launch.js";
import {
  POINTS_SHOWN,
  type PullRequestRead,
  pullRequestPoints,
  pullRequestWorktrees,
  readPullRequest,
  timeAgo,
} from "../lib/pullRequests.js";
import { useNavigation } from "../navigation.js";
import { GUTTER, mono, radius, space, type, usePalette } from "../theme.js";
import { AuthorAvatar } from "../ui/AuthorAvatar.js";
import { Button, EmptyState, Header, SearchField, Section, Segmented, Tappable } from "../ui/components.js";
import { Icon } from "../ui/Icon.js";
import { ConnectionBanner } from "./ConnectionBanner.js";

type Filter = "open" | "merged" | "closed";

type Row = { worktree: WorktreeProjection; status: PullRequestStatusResult; pullRequest: PullRequestInfo };
type Ready = { worktree: WorktreeProjection; status: PullRequestStatusResult; ahead: number };

const SILENT_PROBLEMS = new Set(["no_origin", "unknown_forge", "detached"]);

function inFilter(pullRequest: PullRequestInfo, filter: Filter): boolean {
  if (filter === "open") return pullRequest.state === "OPEN";
  return pullRequest.state === (filter === "merged" ? "MERGED" : "CLOSED");
}

function matchesQuery(row: Row, project: string | undefined, query: string): boolean {
  const words = query.trim().toLowerCase().split(/\s+/u).filter(Boolean);
  if (words.length === 0) return true;
  const { pullRequest, worktree } = row;
  const haystack = [
    `#${pullRequest.number}`,
    pullRequest.title,
    pullRequest.headRefName ?? worktree.branch,
    pullRequest.author?.login,
    pullRequest.author ? `@${pullRequest.author.login}` : undefined,
    project,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return words.every((word) => haystack.includes(word));
}

const byUpdate = (left: Row, right: Row) =>
  Date.parse(right.pullRequest.updatedAt ?? "") - Date.parse(left.pullRequest.updatedAt ?? "") || 0;

/**
 * The pull requests of every branch: Open, Merged, and Closed tabs with counts, instant search,
 * and cards that say in words what each one waits for.
 */
export function PullRequestsScreen() {
  const link = useLink();
  const snapshot = useQuietSnapshot();
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const online = snapshot.state.kind === "online";
  const worktrees = useMemo(() => pullRequestWorktrees(snapshot.projection), [snapshot.projection]);
  const ids = worktrees.map((worktree) => worktree.worktreeId).join(",");
  const [reads, setReads] = useState<Record<string, PullRequestRead>>({});
  const [reading, setReading] = useState(false);
  const [filter, setFilter] = useState<Filter>("open");
  const [query, setQuery] = useState("");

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

  const projectName = useCallback(
    (worktree: WorktreeProjection) =>
      snapshot.projection?.projects.find((project) => project.projectId === worktree.projectId)?.name,
    [snapshot.projection],
  );

  const rows: Row[] = [];
  const ready: Ready[] = [];
  const failures: string[] = [];
  for (const worktree of worktrees) {
    const entry = reads[worktree.worktreeId];
    if (entry?.kind === "failed") failures.push(entry.message);
    if (entry?.kind !== "loaded") continue;
    const problemCode = entry.status.problem?.code;
    if (problemCode && SILENT_PROBLEMS.has(problemCode)) continue;
    const pullRequest = entry.status.pullRequest;
    if (pullRequest) rows.push({ worktree, status: entry.status, pullRequest });
    else if (!entry.status.problem && (entry.status.commitsAhead ?? 0) > 0) {
      ready.push({ worktree, status: entry.status, ahead: entry.status.commitsAhead ?? 0 });
    }
  }

  const openCount = rows.filter((row) => row.pullRequest.state === "OPEN").length;
  const mergedCount = rows.filter((row) => row.pullRequest.state === "MERGED").length;
  const closedCount = rows.filter((row) => row.pullRequest.state === "CLOSED").length;

  const shown = rows
    .filter((row) => inFilter(row.pullRequest, filter) && matchesQuery(row, projectName(row.worktree), query))
    .sort(byUpdate);
  const filteredReady = query.trim()
    ? ready.filter((entry) => {
        const hay = `${entry.worktree.branch} ${projectName(entry.worktree) ?? ""}`.toLowerCase();
        return query
          .trim()
          .toLowerCase()
          .split(/\s+/u)
          .every((word) => hay.includes(word));
      })
    : ready;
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
          keyboardShouldPersistTaps="handled"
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
            <View style={local.controls}>
              <SearchField
                label="Search pull requests"
                placeholder="Title, #number, @author, branch"
                value={query}
                onChangeText={setQuery}
              />
              <Segmented<Filter>
                label="Filter pull requests"
                value={filter}
                onChange={setFilter}
                options={[
                  { value: "open", label: openCount > 0 ? `Open ${openCount}` : "Open" },
                  { value: "merged", label: mergedCount > 0 ? `Merged ${mergedCount}` : "Merged" },
                  { value: "closed", label: closedCount > 0 ? `Closed ${closedCount}` : "Closed" },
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
            <Text style={[local.empty, { color: palette.dim }]}>
              {query.trim() ? `No ${filter} pull requests matching "${query.trim()}".` : `No ${filter} pull requests.`}
            </Text>
          ) : null}

          {shown.length > 0 ? (
            <Section>
              {shown.map((row) => (
                <PullRow key={row.worktree.worktreeId} row={row} project={projectName(row.worktree)} />
              ))}
            </Section>
          ) : null}

          {filteredReady.length > 0 && filter === "open" ? (
            <Section title={`Ready to open  ${filteredReady.length}`}>
              {filteredReady.map((entry) => (
                <ReadyRow
                  key={entry.worktree.worktreeId}
                  entry={entry}
                  project={projectName(entry.worktree)}
                  online={online}
                  onOpened={() => void read()}
                />
              ))}
            </Section>
          ) : null}
        </ScrollView>
      )}
    </View>
  );
}

function PullRow({ row, project }: { row: Row; project: string | undefined }) {
  const navigation = useNavigation();
  const palette = usePalette();
  const { pullRequest, worktree } = row;
  const points = pullRequestPoints(pullRequest).slice(0, POINTS_SHOWN);
  const title = pullRequest.title ?? worktree.branch;
  const age = timeAgo(pullRequest.updatedAt)?.replace(" ago", "");
  const author = pullRequest.author?.login;
  const { additions, deletions } = pullRequest;

  return (
    <Tappable
      accessibilityRole="button"
      accessibilityLabel={[
        title,
        ...(points.length > 0 ? points.map((point) => point.text) : [pullRequest.state.toLowerCase()]),
        `number ${pullRequest.number}`,
        author ? `by ${author}` : undefined,
        project,
      ]
        .filter(Boolean)
        .join(", ")}
      accessibilityHint="Shows its summary, checks and code"
      onPress={() => navigation.push({ name: "pull", worktreeId: worktree.worktreeId })}
      focusRadius={0}
      style={({ pressed }) => [local.row, local.pull, pressed ? { backgroundColor: palette.raised } : null]}
    >
      <AuthorAvatar login={author ?? project ?? `pr-${pullRequest.number}`} size={32} />
      <View style={local.cardBody}>
        <View style={local.titleLine}>
          <Text style={[local.title, { color: palette.text }]} numberOfLines={2}>
            {title}
          </Text>
          {age ? <Text style={[local.time, { color: palette.dim }]}>{age}</Text> : null}
        </View>
        {points.length > 0 ? (
          <Text style={[local.points, { color: palette.dim }]} numberOfLines={1}>
            {points.map((point, index) => (
              <Text key={point.text} style={{ color: palette.tones[point.tone].ink }}>
                {index > 0 ? <Text style={{ color: palette.dim }}>{"  ·  "}</Text> : null}
                {point.text}
              </Text>
            ))}
          </Text>
        ) : null}
        <View style={local.metaLine}>
          <Text style={[local.metaText, local.grow, { color: palette.dim }]} numberOfLines={1}>
            {[`#${pullRequest.number}`, author, project].filter(Boolean).join("  ·  ")}
          </Text>
          {additions !== undefined && deletions !== undefined ? (
            <Text style={local.lines}>
              <Text style={{ color: palette.tones.green.ink }}>{`+${additions}`}</Text>
              <Text style={{ color: palette.tones.red.ink }}>{` −${deletions}`}</Text>
            </Text>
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
    <View style={local.row}>
      <View style={local.readyHead}>
        <View style={[local.tile, { backgroundColor: palette.well }]}>
          <Icon name="branch" size={17} color={palette.muted} strokeWidth={2} />
        </View>
        <View style={local.cardBody}>
          <Text style={[local.branchTitle, { color: palette.text }]} numberOfLines={1}>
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
  content: { paddingHorizontal: space.lg, paddingTop: space.xs, gap: space.md },
  controls: { gap: space.sm + 2 },
  empty: { ...type.footnote, paddingTop: space.sm },
  row: { paddingHorizontal: GUTTER, paddingVertical: space.md, gap: space.sm + 2 },
  pull: { flexDirection: "row", alignItems: "flex-start", gap: space.md },
  grow: { flex: 1 },
  cardBody: { flex: 1, minWidth: 0, gap: 2 },
  titleLine: { flexDirection: "row", alignItems: "flex-start", gap: space.sm },
  title: { ...type.body, fontWeight: "500", flex: 1 },
  time: { ...type.caption, fontVariant: ["tabular-nums"], paddingTop: 3 },
  points: { ...type.footnote },
  metaText: { ...type.caption },
  metaLine: { flexDirection: "row", alignItems: "center", gap: space.md, marginTop: 2 },
  lines: { ...type.caption, fontFamily: mono, fontVariant: ["tabular-nums"] },
  tile: { width: 32, height: 32, borderRadius: radius.round, alignItems: "center", justifyContent: "center" },
  readyHead: { flexDirection: "row", alignItems: "center", gap: space.md },
  branchTitle: { ...type.footnote, fontFamily: mono },
  actions: { flexDirection: "row", gap: space.sm, paddingLeft: 32 + space.md },
});
