import type { PullRequestInfo, PullRequestStatusResult, WorktreeProjection } from "@zli-v2/contracts";
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { Alert, RefreshControl, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useLink, useQuietSnapshot } from "../LinkContext.js";
import { sendCommand } from "../lib/launch.js";
import { type PullRequestRead, pullRequestWorktrees, readPullRequest, timeAgo } from "../lib/pullRequests.js";
import type { Tone } from "../lib/views.js";
import { useNavigation } from "../navigation.js";
import { mono, radius, space, type, usePalette } from "../theme.js";
import { AuthorAvatar, type AvatarStatus } from "../ui/AuthorAvatar.js";
import { CheckTicks } from "../ui/CheckTicks.js";
import { Button, EmptyState, Header, Segmented, Tappable } from "../ui/components.js";
import { Icon } from "../ui/Icon.js";
import { ConnectionBanner } from "./ConnectionBanner.js";

type Filter = "open" | "merged" | "closed";

type Row = { worktree: WorktreeProjection; status: PullRequestStatusResult; pullRequest: PullRequestInfo };
type Ready = { worktree: WorktreeProjection; status: PullRequestStatusResult; ahead: number };

const SILENT_PROBLEMS = new Set(["no_origin", "unknown_forge", "detached"]);

/** Where a pull request stands, as the desktop's list words and colors it. `worded` states show their word. */
function standing(pullRequest: PullRequestInfo): {
  label: string;
  tone: Tone;
  worded: boolean;
  avatarStatus: AvatarStatus;
} {
  if (pullRequest.state === "MERGED") {
    return { label: "Merged", tone: "blue", worded: false, avatarStatus: "merged" };
  }
  if (pullRequest.state === "CLOSED") {
    return { label: "Closed", tone: "neutral", worded: false, avatarStatus: "closed" };
  }
  const checks = pullRequest.checks ?? [];
  if (checks.some((check) => check.state === "failed")) {
    return { label: "Checks failed", tone: "red", worded: true, avatarStatus: "failed" };
  }
  if (checks.some((check) => check.state === "pending")) {
    return { label: "Checks running", tone: "amber", worded: false, avatarStatus: "open" };
  }
  if (pullRequest.isDraft) {
    return { label: "Draft", tone: "neutral", worded: true, avatarStatus: "draft" };
  }
  if (pullRequest.reviewDecision === "APPROVED") {
    return { label: "Approved", tone: "green", worded: true, avatarStatus: "open" };
  }
  return { label: "Open", tone: "green", worded: false, avatarStatus: "open" };
}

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
 * and individually spaced cards with author avatars, checks, and diff stats.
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
              <View style={[local.searchWrap, { backgroundColor: palette.surface, borderColor: palette.border }]}>
                <Icon name="search" size={16} color={palette.dim} />
                <TextInput
                  value={query}
                  onChangeText={setQuery}
                  placeholder="Search title, #number, @author, branch"
                  placeholderTextColor={palette.dim}
                  returnKeyType="search"
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={[local.searchInput, { color: palette.text }]}
                  accessibilityLabel="Search pull requests"
                />
                {query.length > 0 ? (
                  <Tappable
                    accessibilityRole="button"
                    accessibilityLabel="Clear search"
                    onPress={() => setQuery("")}
                    focusRadius={radius.round}
                    style={local.clearBtn}
                  >
                    <Icon name="x" size={14} color={palette.muted} />
                  </Tappable>
                ) : null}
              </View>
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
            <View style={local.cards}>
              {shown.map((row) => (
                <PullCard key={row.worktree.worktreeId} row={row} project={projectName(row.worktree)} />
              ))}
            </View>
          ) : null}

          {filteredReady.length > 0 && filter === "open" ? (
            <Group label="Ready to open" count={filteredReady.length}>
              {filteredReady.map((entry) => (
                <ReadyCard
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
      <View style={local.cards}>{children}</View>
    </View>
  );
}

function DiffStatBar({ additions, deletions }: { additions: number; deletions: number }) {
  const palette = usePalette();
  const total = additions + deletions;
  if (total === 0) return null;
  const blocks = 5;
  const addBlocks = additions === 0 ? 0 : Math.max(1, Math.round((additions / total) * blocks));
  const delBlocks =
    deletions === 0 ? 0 : Math.max(1, Math.min(blocks - addBlocks, Math.round((deletions / total) * blocks)));
  const neutralBlocks = Math.max(0, blocks - addBlocks - delBlocks);
  return (
    <View style={local.diffStat}>
      <Text style={local.diffText}>
        <Text style={{ color: palette.tones.green.ink }}>{`+${additions}`}</Text>
        <Text style={{ color: palette.tones.red.ink }}>{` −${deletions}`}</Text>
      </Text>
      <View style={local.diffBlocks}>
        {Array.from({ length: addBlocks }).map((_, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: fixed 5-segment diffstat indicator.
          <View key={`a-${i}`} style={[local.diffBlock, { backgroundColor: palette.tones.green.ink }]} />
        ))}
        {Array.from({ length: delBlocks }).map((_, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: fixed 5-segment diffstat indicator.
          <View key={`d-${i}`} style={[local.diffBlock, { backgroundColor: palette.tones.red.ink }]} />
        ))}
        {Array.from({ length: neutralBlocks }).map((_, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: fixed 5-segment diffstat indicator.
          <View key={`n-${i}`} style={[local.diffBlock, { backgroundColor: palette.border }]} />
        ))}
      </View>
    </View>
  );
}

function PullCard({ row, project }: { row: Row; project: string | undefined }) {
  const navigation = useNavigation();
  const palette = usePalette();
  const { pullRequest, worktree } = row;
  const state = standing(pullRequest);
  const tone = palette.tones[state.tone];
  const checks = pullRequest.state === "CLOSED" ? [] : (pullRequest.checks ?? []);
  const passed = checks.filter((check) => check.state === "passed").length;
  const title = pullRequest.title ?? worktree.branch;
  const age = timeAgo(pullRequest.updatedAt)?.replace(" ago", "");
  const branch = pullRequest.headRefName ?? worktree.branch;
  const author = pullRequest.author?.login;
  const hasDiff = pullRequest.additions !== undefined && pullRequest.deletions !== undefined;

  return (
    <Tappable
      accessibilityRole="button"
      accessibilityLabel={[
        title,
        state.label,
        `number ${pullRequest.number}`,
        author ? `by ${author}` : undefined,
        project,
        checks.length > 0 ? `${passed} of ${checks.length} checks passed` : undefined,
      ]
        .filter(Boolean)
        .join(", ")}
      accessibilityHint="Shows its summary, checks and code"
      onPress={() => navigation.push({ name: "pull", worktreeId: worktree.worktreeId })}
      focusRadius={radius.island}
      style={({ pressed }) => [
        local.card,
        {
          backgroundColor: pressed ? palette.raised : palette.surface,
          borderColor: palette.border,
        },
      ]}
    >
      <View style={local.cardTop}>
        <AuthorAvatar
          login={author ?? project ?? `pr-${pullRequest.number}`}
          size={36}
          status={state.avatarStatus}
          badgeBorderColor={palette.surface}
        />
        <View style={local.cardBody}>
          <View style={local.titleLine}>
            <Text style={[local.title, { color: palette.text }]} numberOfLines={2}>
              {title}
            </Text>
            {age ? <Text style={[local.time, { color: palette.dim }]}>{age}</Text> : null}
          </View>
          <View style={local.meta}>
            {state.worded ? (
              <View style={[local.pill, { backgroundColor: tone.soft }]}>
                <Text style={[local.pillText, { color: tone.ink }]}>{state.label}</Text>
              </View>
            ) : null}
            <Text style={[local.metaMono, { color: palette.dim }]}>{`#${pullRequest.number}`}</Text>
            {author ? (
              <Text style={[local.metaText, { color: palette.muted }]} numberOfLines={1}>
                {`@${author}`}
              </Text>
            ) : null}
            {project ? (
              <Text style={[local.metaText, local.project, { color: palette.dim }]} numberOfLines={1}>
                {project}
              </Text>
            ) : null}
          </View>
        </View>
      </View>

      <View style={[local.cardFoot, { borderTopColor: palette.separator }]}>
        <View style={local.branchWrap}>
          <Icon name="branch" size={12} color={palette.dim} />
          <Text style={[local.branchMono, { color: palette.muted }]} numberOfLines={1}>
            {branch}
          </Text>
        </View>
        <View style={local.footRight}>
          {hasDiff ? (
            <DiffStatBar additions={pullRequest.additions ?? 0} deletions={pullRequest.deletions ?? 0} />
          ) : null}
          {checks.length > 0 ? (
            <View style={local.checks}>
              <View style={local.ticks}>
                <CheckTicks checks={checks} height={8} />
              </View>
              <Text style={[local.metaMono, { color: palette.dim }]}>{`${passed}/${checks.length}`}</Text>
            </View>
          ) : null}
        </View>
      </View>
    </Tappable>
  );
}

/** A branch with commits and no pull request: what it is, and the two ways to open one. */
function ReadyCard({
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
    <View style={[local.card, { backgroundColor: palette.surface, borderColor: palette.border }]}>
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
  searchWrap: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    minHeight: 42,
    paddingHorizontal: space.md,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
  },
  searchInput: { flex: 1, ...type.footnote, paddingVertical: space.xs },
  clearBtn: { width: 24, height: 24, alignItems: "center", justifyContent: "center" },
  empty: { ...type.footnote, paddingHorizontal: space.xs, paddingTop: space.sm },
  group: { gap: space.sm },
  heading: { ...type.caption, fontWeight: "600", paddingHorizontal: space.xs, paddingTop: space.xs },
  headingCount: { fontWeight: "400", fontVariant: ["tabular-nums"] },
  cards: { gap: space.md },
  card: {
    borderRadius: radius.island,
    borderWidth: StyleSheet.hairlineWidth,
    padding: space.md + 2,
    gap: space.sm + 2,
  },
  cardTop: { flexDirection: "row", alignItems: "flex-start", gap: space.md },
  cardBody: { flex: 1, minWidth: 0, gap: 4 },
  titleLine: { flexDirection: "row", alignItems: "flex-start", gap: space.sm },
  title: { ...type.footnote, fontWeight: "600", flex: 1 },
  time: { fontSize: 11, lineHeight: 16, fontVariant: ["tabular-nums"], paddingTop: 1 },
  meta: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs + 2, minWidth: 0 },
  pill: { paddingHorizontal: 7, paddingVertical: 1, borderRadius: radius.round },
  pillText: { fontSize: 11, lineHeight: 15, fontWeight: "600" },
  metaText: { ...type.caption },
  metaMono: { ...type.caption, fontFamily: mono, fontVariant: ["tabular-nums"] },
  project: { flexShrink: 1 },
  cardFoot: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.sm,
    paddingTop: space.sm,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  branchWrap: { flexDirection: "row", alignItems: "center", gap: 5, flex: 1, minWidth: 0 },
  branchMono: { fontFamily: mono, fontSize: 11.5, lineHeight: 15, flexShrink: 1 },
  footRight: { flexDirection: "row", alignItems: "center", gap: space.sm, flexShrink: 0 },
  diffStat: { flexDirection: "row", alignItems: "center", gap: 5 },
  diffText: { fontFamily: mono, fontSize: 11, lineHeight: 14, fontVariant: ["tabular-nums"] },
  diffBlocks: { flexDirection: "row", gap: 1.5 },
  diffBlock: { width: 5, height: 5, borderRadius: 1.5 },
  checks: { flexDirection: "row", alignItems: "center", gap: 5 },
  ticks: { width: 44 },
  tile: { width: 36, height: 36, borderRadius: 18, alignItems: "center", justifyContent: "center" },
  readyHead: { flexDirection: "row", alignItems: "center", gap: space.md },
  branchTitle: { ...type.footnote, fontWeight: "600" },
  actions: { flexDirection: "row", gap: space.sm, paddingLeft: 36 + space.md },
});
