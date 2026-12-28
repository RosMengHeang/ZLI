import type {
  PullRequestCheck,
  PullRequestInfo,
  PullRequestReviewSummary,
  PullRequestReviewThread,
  PullRequestStatusResult,
} from "@zli-v2/contracts";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Linking,
  RefreshControl,
  ScrollView,
  type ScrollViewInstance,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useLink, useQuietSnapshot } from "../LinkContext.js";
import {
  type CheckLogRead,
  type CommentsRead,
  checksSummary,
  POINTS_SHOWN,
  type PullRequestPoint,
  type PullRequestRead,
  pullRequestPoints,
  readCheckLog,
  readComments,
  readPullRequest,
  sortedChecks,
  timeAgo,
} from "../lib/pullRequests.js";
import type { Tone } from "../lib/views.js";
import { useNavigation } from "../navigation.js";
import { mono, type Palette, radius, space, type, useChatText, usePalette } from "../theme.js";
import { AuthorAvatar } from "../ui/AuthorAvatar.js";
import { Button, EmptyState, Header, IconButton, Notice, Tappable } from "../ui/components.js";
import { Icon, type IconName } from "../ui/Icon.js";
import { Markdown } from "../ui/Markdown.js";
import { ConnectionBanner } from "./ConnectionBanner.js";

/** A description longer than this starts folded, so checks and comments stay in reach. */
const LONG_BODY = 700;

type Tab = "summary" | "code";

/**
 * One branch's pull request, laid out like the desktop's pull request panel: the title, a byline with the
 * state, number, author, branches and age, then Summary and Code. Summary starts with what the pull request
 * waits for, then holds the description, the checks (a failed one opens the end of its log) and the comments; Code lists the files the branch changes.
 * Merging and replying stay on the desktop.
 */
export function PullRequestScreen({ worktreeId }: { worktreeId: string }) {
  const navigation = useNavigation();
  const link = useLink();
  const snapshot = useQuietSnapshot();
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const online = snapshot.state.kind === "online";
  const worktree = snapshot.projection?.worktrees.find((candidate) => candidate.worktreeId === worktreeId);
  const [read, setRead] = useState<PullRequestRead>();
  const [comments, setComments] = useState<CommentsRead>();
  const [refreshing, setRefreshing] = useState(false);
  const [tab, setTab] = useState<Tab>("summary");
  const scroller = useRef<ScrollViewInstance>(null);
  const places = useRef({ tabs: 0, body: 0, checks: 0, comments: 0 });
  const jump = (about: "checks" | "comments") => {
    const { tabs, body, [about]: section } = places.current;
    scroller.current?.scrollTo({ y: body + section - tabs - space.md, animated: true });
  };

  const load = useCallback(async () => {
    if (!online) return;
    setRefreshing(true);
    const status = await readPullRequest(link, worktreeId);
    setRead(status);
    const threads = status.kind === "loaded" && status.status.forge?.capabilities.reviewThreads !== false;
    if (status.kind === "loaded" && status.status.pullRequest && threads) {
      setComments(await readComments(link, worktreeId));
    }
    setRefreshing(false);
  }, [link, worktreeId, online]);

  useEffect(() => {
    void load();
  }, [load]);

  const status: PullRequestStatusResult | undefined = read?.kind === "loaded" ? read.status : undefined;
  const pullRequest = status?.pullRequest;
  const noun = status?.forge?.requestNoun ?? "pull request";
  const forge = status?.forge?.label ?? "GitHub";
  const open = () => {
    if (pullRequest) void Linking.openURL(pullRequest.url).catch(() => {});
  };

  return (
    <View style={[local.screen, { backgroundColor: palette.surface }]}>
      <Header
        title={noun === "merge request" ? "Merge request" : "Pull request"}
        onBack={navigation.back}
        actions={
          pullRequest ? (
            <IconButton icon="external" label={`Open on ${forge}`} variant="plain" onPress={open} />
          ) : undefined
        }
      />
      <ConnectionBanner />
      {!read ? (
        <EmptyState
          busy={online}
          title={online ? `Looking for the ${noun} of ${worktree?.branch ?? "this branch"}` : "Offline"}
          {...(online ? {} : { message: "Pull requests are read through the desktop. Reconnect to see this one." })}
        />
      ) : read.kind === "failed" ? (
        <EmptyState
          icon="alert"
          title={`Could not read the ${noun}`}
          message={read.message}
          action={{ label: "Try again", onPress: () => void load() }}
        />
      ) : !pullRequest ? (
        <EmptyState
          icon="pullRequest"
          title={`${worktree?.branch ?? "This branch"} has no ${noun} yet`}
          message={status?.problem?.message ?? `Open one from the ${noun}s list.`}
          action={{ label: "Back", onPress: navigation.back }}
        />
      ) : (
        <ScrollView
          ref={scroller}
          stickyHeaderIndices={[1]}
          contentContainerStyle={{ paddingBottom: insets.bottom + space.xxl }}
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={() => void load()}
              tintColor={palette.muted}
              colors={[palette.accent]}
              progressBackgroundColor={palette.raised}
            />
          }
        >
          <Head pullRequest={pullRequest} branch={worktree?.branch} base={status?.defaults.base} noun={noun} />
          <View
            onLayout={({ nativeEvent }) => {
              places.current.tabs = nativeEvent.layout.height;
            }}
          >
            <Tabs tab={tab} onChange={setTab} pullRequest={pullRequest} />
          </View>
          {tab === "summary" ? (
            <View
              style={local.body}
              onLayout={({ nativeEvent }) => {
                places.current.body = nativeEvent.layout.y;
              }}
            >
              <Points points={pullRequestPoints(pullRequest)} onJump={jump} />
              <Description body={pullRequest.body} />
              {pullRequest.checks && pullRequest.checks.length > 0 ? (
                <View
                  onLayout={({ nativeEvent }) => {
                    places.current.checks = nativeEvent.layout.y;
                  }}
                >
                  <Checks
                    checks={pullRequest.checks}
                    worktreeId={worktreeId}
                    canReadLogs={online && status?.forge?.capabilities.checkLog !== false}
                  />
                </View>
              ) : null}
              <View
                onLayout={({ nativeEvent }) => {
                  places.current.comments = nativeEvent.layout.y;
                }}
              >
                <Comments comments={comments} />
              </View>
              <Text style={[local.footnote, { color: palette.dim }]}>
                {`To merge or reply, use ${forge}, or ZLI on your computer (${snapshot.pairing.desktopName}).`}
              </Text>
            </View>
          ) : (
            <Code worktreeId={worktreeId} base={pullRequest.baseRefName ?? status?.defaults.base} />
          )}
        </ScrollView>
      )}
    </View>
  );
}

type PrState = "Draft" | "Open" | "Merged" | "Closed";

/** The state as GitHub shows it, in the desktop's chip colors. */
function prState(pullRequest: PullRequestInfo): PrState {
  if (pullRequest.isDraft && pullRequest.state === "OPEN") return "Draft";
  return pullRequest.state === "OPEN" ? "Open" : pullRequest.state === "MERGED" ? "Merged" : "Closed";
}

function stateColors(state: PrState, palette: Palette): { ink: string; soft: string } {
  if (state === "Open") return palette.tones.green;
  if (state === "Merged") return palette.tones.blue;
  return palette.tones.neutral;
}

function Head({
  pullRequest,
  branch,
  base,
  noun,
}: {
  pullRequest: PullRequestInfo;
  branch: string | undefined;
  base: string | undefined;
  noun: string;
}) {
  const palette = usePalette();
  const state = prState(pullRequest);
  const colors = stateColors(state, palette);
  const head = pullRequest.headRefName ?? branch ?? "";
  const into = pullRequest.baseRefName ?? base ?? "base";
  const updated = timeAgo(pullRequest.updatedAt);
  const bits: ReactNode[] = [
    <Text key="n" style={[local.byText, { color: palette.muted }]}>{`#${pullRequest.number}`}</Text>,
  ];
  if (pullRequest.author) {
    bits.push(
      <View key="a" style={local.authorChip}>
        <AuthorAvatar login={pullRequest.author.login} size={18} />
        <Text style={[local.byText, { color: palette.text, fontWeight: "500" }]}>{pullRequest.author.login}</Text>
      </View>,
    );
  }
  bits.push(
    <View key="b" style={local.branches} accessible accessibilityLabel={`${head} into ${into}`}>
      <Text style={[local.byText, local.mono, { color: palette.muted }]} numberOfLines={1}>
        {head}
      </Text>
      <Icon name="arrowRight" size={11} color={palette.dim} />
      <Text style={[local.byText, local.mono, { color: palette.muted }]} numberOfLines={1}>
        {into}
      </Text>
    </View>,
  );
  if (updated) {
    bits.push(<Text key="u" style={[local.byText, { color: palette.dim }]}>{`updated ${updated}`}</Text>);
  }
  return (
    <View style={local.head}>
      <Text selectable accessibilityRole="header" style={[local.title, { color: palette.text }]}>
        {pullRequest.title ?? `${noun} #${pullRequest.number}`}
      </Text>
      <View style={local.byline}>
        <View style={[local.state, { backgroundColor: colors.soft }]}>
          <Icon name={state === "Merged" ? "merge" : "pullRequest"} size={12} color={colors.ink} strokeWidth={2} />
          <Text style={[local.stateText, { color: colors.ink }]}>{state}</Text>
        </View>
        {bits.flatMap((bit, index) =>
          index === 0
            ? [bit]
            : [
                <Text
                  key={`dot-${(bit as { key?: string | null }).key}`}
                  style={[local.byText, { color: palette.dim }]}
                >
                  ·
                </Text>,
                bit,
              ],
        )}
        {pullRequest.autoMerge ? (
          <View style={[local.state, { backgroundColor: palette.tones.blue.soft }]}>
            <Text style={[local.stateText, { color: palette.tones.blue.ink }]}>Auto-merge on</Text>
          </View>
        ) : null}
      </View>
    </View>
  );
}

function Tabs({
  tab,
  onChange,
  pullRequest,
}: {
  tab: Tab;
  onChange: (tab: Tab) => void;
  pullRequest: PullRequestInfo;
}) {
  const palette = usePalette();
  const item = (value: Tab, label: string, count?: number) => {
    const on = tab === value;
    return (
      <Tappable
        accessibilityRole="tab"
        accessibilityState={{ selected: on }}
        accessibilityLabel={count === undefined ? label : `${label}, ${count} files`}
        onPress={() => onChange(value)}
        focusRadius={radius.sm}
        style={[local.tab, on ? { backgroundColor: palette.overlay } : null]}
      >
        <Text style={[local.tabText, { color: on ? palette.text : palette.muted }]}>{label}</Text>
        {count !== undefined ? (
          <View style={[local.tabCount, { backgroundColor: palette.well }]}>
            <Text style={[local.tabCountText, { color: palette.muted }]}>{count}</Text>
          </View>
        ) : null}
      </Tappable>
    );
  };
  return (
    <View
      accessibilityRole="tablist"
      style={[local.tabs, { backgroundColor: palette.surface, borderColor: palette.border }]}
    >
      {item("summary", "Summary")}
      {item("code", "Code", pullRequest.changedFiles)}
      <View style={local.spacer} />
      {pullRequest.additions !== undefined && pullRequest.deletions !== undefined ? (
        <Text
          style={local.size}
          accessibilityLabel={`${pullRequest.additions} lines added, ${pullRequest.deletions} removed`}
        >
          <Text style={{ color: palette.tones.green.ink }}>{`+${pullRequest.additions}`}</Text>
          <Text style={{ color: palette.tones.red.ink }}>{`  −${pullRequest.deletions}`}</Text>
        </Text>
      ) : null}
    </View>
  );
}

/** What the pull request waits for, in one line. A tap goes to the part of the page that says more. */
function Points({
  points,
  onJump,
}: {
  points: readonly PullRequestPoint[];
  onJump: (about: "checks" | "comments") => void;
}) {
  const palette = usePalette();
  // The byline's chip already says Draft.
  const shown = points.filter((point) => point.about !== "draft").slice(0, POINTS_SHOWN);
  if (shown.length === 0) return null;
  return (
    <View style={local.points}>
      {shown.map(({ text, tone, about }) => (
        <Tappable
          key={text}
          accessibilityRole="button"
          accessibilityLabel={text}
          accessibilityHint={`Goes to the ${about}`}
          onPress={() => (about === "draft" ? undefined : onJump(about))}
          hitSlop={{ top: 8, bottom: 8 }}
          focusRadius={radius.sm}
          style={({ pressed }) => [local.point, pressed ? { opacity: 0.6 } : null]}
        >
          <Text style={[local.pointText, { color: palette.tones[tone].ink }]}>{text}</Text>
          <Icon name="chevronDown" size={13} color={palette.dim} />
        </Tappable>
      ))}
    </View>
  );
}

function Description({ body }: { body: string | undefined }) {
  const palette = usePalette();
  const chatText = useChatText();
  const text = body?.trim();
  const long = (text?.length ?? 0) > LONG_BODY;
  const [open, setOpen] = useState(false);
  if (!text) {
    return <Text style={[local.note, { color: palette.dim }]}>The author left no description.</Text>;
  }
  return (
    <View style={local.section}>
      <View style={long && !open ? local.folded : null}>
        <Markdown text={text} size={{ fontSize: chatText.fontSize - 1, lineHeight: chatText.lineHeight - 2 }} />
      </View>
      {long ? (
        <Button
          label={open ? "Show less" : "Show the whole description"}
          variant="quiet"
          onPress={() => setOpen((value) => !value)}
        />
      ) : null}
    </View>
  );
}

const CHECK_ICON: Record<PullRequestCheck["state"], IconName> = {
  passed: "check",
  failed: "alert",
  pending: "loader",
  skipped: "x",
};
const CHECK_WORD: Record<PullRequestCheck["state"], string> = {
  passed: "Passed",
  failed: "Failed",
  pending: "Running",
  skipped: "Skipped",
};
const CHECK_TONE: Record<PullRequestCheck["state"], Tone> = {
  passed: "green",
  failed: "red",
  pending: "amber",
  skipped: "neutral",
};

/** Failed and running checks as rows. The ones that are over and fine fold into one. */
function Checks({
  checks,
  worktreeId,
  canReadLogs,
}: {
  checks: readonly PullRequestCheck[];
  worktreeId: string;
  canReadLogs: boolean;
}) {
  const palette = usePalette();
  const [open, setOpen] = useState(false);
  const sorted = sortedChecks(checks);
  const active = sorted.filter((check) => check.state === "failed" || check.state === "pending");
  const settled = sorted.slice(active.length);
  const passed = checksSummary({ checks: [...checks] })?.passed ?? 0;
  const skipped = settled.length - passed;
  const settledText = [passed > 0 ? `${passed} passed` : undefined, skipped > 0 ? `${skipped} skipped` : undefined]
    .filter(Boolean)
    .join(", ");
  const row = (check: PullRequestCheck, index: number) => (
    <CheckRow
      key={`${check.workflow ?? ""}/${check.name}/${index}`}
      check={check}
      worktreeId={worktreeId}
      canReadLog={canReadLogs && check.state === "failed" && check.url !== undefined}
    />
  );
  return (
    <View style={local.section}>
      <View style={local.sectionHead}>
        <Text accessibilityRole="header" style={[local.sectionTitle, { color: palette.muted }]}>
          Checks
        </Text>
        {active.length > 0 ? (
          <Text style={[local.caption, { color: palette.dim }]}>{`${passed} of ${checks.length} passed`}</Text>
        ) : null}
      </View>
      <View style={[local.box, local.boxList, { borderColor: palette.border }]}>
        {active.map(row)}
        {settled.length > 1 ? (
          <Tappable
            accessibilityRole="button"
            accessibilityState={{ expanded: open }}
            accessibilityLabel={settledText}
            onPress={() => setOpen((value) => !value)}
            focusRadius={radius.sm}
            style={({ pressed }) => [local.check, pressed ? { backgroundColor: palette.raised } : null]}
          >
            <Icon
              name={passed > 0 ? "check" : "x"}
              size={14}
              color={palette.tones[passed > 0 ? "green" : "neutral"].ink}
              strokeWidth={2}
            />
            <Text style={[local.checkName, { color: palette.text }]}>{settledText}</Text>
            <Icon name={open ? "chevronUp" : "chevronDown"} size={13} color={palette.dim} />
          </Tappable>
        ) : null}
        {open || settled.length === 1 ? settled.map(row) : null}
      </View>
    </View>
  );
}

function CheckRow({
  check,
  worktreeId,
  canReadLog,
}: {
  check: PullRequestCheck;
  worktreeId: string;
  canReadLog: boolean;
}) {
  const link = useLink();
  const palette = usePalette();
  const [log, setLog] = useState<CheckLogRead | "loading">();
  const ink = palette.tones[CHECK_TONE[check.state]].ink;
  const toggle = async () => {
    if (log) {
      setLog(undefined);
      return;
    }
    setLog("loading");
    setLog(await readCheckLog(link, worktreeId, check.url ?? ""));
  };
  const url = check.url;
  const onPress = canReadLog ? () => void toggle() : url ? () => void Linking.openURL(url).catch(() => {}) : undefined;
  const body = (
    <>
      <Icon name={CHECK_ICON[check.state]} size={14} color={ink} strokeWidth={2} />
      <Text style={[local.checkName, { color: palette.text }]} numberOfLines={1}>
        {check.workflow ? <Text style={{ color: palette.dim }}>{`${check.workflow} / `}</Text> : null}
        {check.name}
      </Text>
      <Text style={[local.checkState, { color: check.state === "passed" ? palette.muted : ink }]}>
        {CHECK_WORD[check.state]}
      </Text>
      {canReadLog ? <Icon name={log ? "chevronUp" : "chevronDown"} size={13} color={palette.dim} /> : null}
    </>
  );
  const label = `${check.workflow ? `${check.workflow}, ` : ""}${check.name}, ${CHECK_WORD[check.state]}`;
  return (
    <View>
      {onPress ? (
        <Tappable
          accessibilityRole="button"
          accessibilityLabel={label}
          accessibilityHint={canReadLog ? "Shows the end of the failed log" : "Opens the check in the browser"}
          {...(canReadLog ? { accessibilityState: { expanded: log !== undefined } } : {})}
          onPress={onPress}
          focusRadius={radius.sm}
          style={({ pressed }) => [local.check, pressed ? { backgroundColor: palette.raised } : null]}
        >
          {body}
        </Tappable>
      ) : (
        <View style={local.check} accessible accessibilityLabel={label}>
          {body}
        </View>
      )}
      {log === "loading" ? (
        <View style={local.logBusy}>
          <ActivityIndicator size="small" color={palette.muted} />
          <Text style={[local.caption, { color: palette.muted }]}>Reading the log</Text>
        </View>
      ) : log?.kind === "failed" ? (
        <View style={local.logWrap}>
          <Notice tone="error" message={log.message} />
        </View>
      ) : log?.kind === "loaded" ? (
        <View style={[local.log, { backgroundColor: palette.well, borderColor: palette.border }]}>
          {log.log.truncated ? (
            <Text style={[local.caption, { color: palette.dim }]}>Earlier lines left out</Text>
          ) : null}
          <ScrollView horizontal showsHorizontalScrollIndicator={false}>
            <Text selectable style={[local.logText, { color: palette.text }]}>
              {log.log.excerpt.trim() || "The log had no lines."}
            </Text>
          </ScrollView>
        </View>
      ) : null}
    </View>
  );
}

const REVIEW_STATE: Record<PullRequestReviewSummary["state"], { label: string; tone: Tone }> = {
  APPROVED: { label: "Approved", tone: "green" },
  CHANGES_REQUESTED: { label: "Changes requested", tone: "amber" },
  COMMENTED: { label: "Commented", tone: "neutral" },
};

function Comments({ comments }: { comments: CommentsRead | undefined }) {
  const palette = usePalette();
  const loaded = comments?.kind === "loaded" ? comments.comments : undefined;
  const reviews = loaded?.reviews ?? [];
  const threads = loaded?.threads ?? [];
  return (
    <View style={local.section}>
      <Text accessibilityRole="header" style={[local.sectionTitle, { color: palette.muted }]}>
        Comments
      </Text>
      {comments === undefined ? (
        <View style={local.logBusy}>
          <ActivityIndicator size="small" color={palette.muted} />
          <Text style={[local.caption, { color: palette.muted }]}>Reading comments</Text>
        </View>
      ) : comments.kind === "failed" ? (
        <Notice tone="warning" message={comments.message} />
      ) : reviews.length === 0 && threads.length === 0 ? (
        <Text style={[local.note, { color: palette.dim }]}>No open comments.</Text>
      ) : null}
      {reviews.map((review) => (
        <ReviewCard key={review.id} review={review} />
      ))}
      {threads.map((thread) => (
        <ThreadCard key={thread.id} thread={thread} />
      ))}
    </View>
  );
}

function ReviewCard({ review }: { review: PullRequestReviewSummary }) {
  const palette = usePalette();
  const size = useSmallText();
  const state = REVIEW_STATE[review.state];
  return (
    <View style={[local.box, local.card, { borderColor: palette.border }]}>
      <View style={local.cardHead}>
        <Avatar login={review.author} />
        <Text style={[local.author, { color: palette.text }]} numberOfLines={1}>
          {review.author}
        </Text>
        <Text style={[local.caption, { color: palette.tones[state.tone].ink }]}>{state.label}</Text>
      </View>
      <Markdown text={review.body} size={size} />
    </View>
  );
}

function ThreadCard({ thread }: { thread: PullRequestReviewThread }) {
  const palette = usePalette();
  const size = useSmallText();
  const where = thread.line
    ? `${thread.path}:${thread.startLine && thread.startLine !== thread.line ? `${thread.startLine}-` : ""}${thread.line}`
    : thread.path;
  const hunk = thread.diffHunk?.split("\n").slice(-4) ?? [];
  return (
    <View style={[local.box, { borderColor: palette.border }]}>
      <View style={local.threadHead}>
        <Icon name="file" size={13} color={palette.muted} />
        <Text style={[local.path, { color: palette.muted }]} numberOfLines={1}>
          {where}
        </Text>
        {thread.outdated ? <Text style={[local.caption, { color: palette.dim }]}>Outdated</Text> : null}
      </View>
      {hunk.length > 0 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={local.hunk}
          contentContainerStyle={local.hunkLines}
        >
          <View>
            {hunk.map((line, index) => (
              <Text
                // biome-ignore lint/suspicious/noArrayIndexKey: lines of one hunk never reorder.
                key={index}
                style={[
                  local.hunkLine,
                  {
                    color: line.startsWith("+")
                      ? palette.tones.green.ink
                      : line.startsWith("-")
                        ? palette.tones.red.ink
                        : palette.muted,
                  },
                ]}
              >
                {line || " "}
              </Text>
            ))}
          </View>
        </ScrollView>
      ) : null}
      {thread.comments.map((comment, index) => (
        <View
          key={comment.id ?? `${comment.author}${index}`}
          style={[local.comment, { borderTopColor: palette.separator, borderTopWidth: StyleSheet.hairlineWidth }]}
        >
          <View style={local.cardHead}>
            <Avatar login={comment.author} />
            <Text style={[local.author, { color: palette.text }]} numberOfLines={1}>
              {comment.author}
            </Text>
            {comment.createdAt ? (
              <Text style={[local.caption, { color: palette.dim }]}>{timeAgo(comment.createdAt)}</Text>
            ) : null}
          </View>
          <Markdown text={comment.body} size={size} />
        </View>
      ))}
    </View>
  );
}

/** The files the branch changes, from the desktop's Changes for this worktree. */
function Code({ worktreeId, base }: { worktreeId: string; base: string | undefined }) {
  const navigation = useNavigation();
  const palette = usePalette();
  const snapshot = useQuietSnapshot();
  const review = snapshot.projection?.reviews?.find((candidate) => candidate.worktreeId === worktreeId);
  const files = review?.files ?? [];
  return (
    <View style={local.body}>
      <Text style={[local.caption, { color: palette.muted }]}>
        {review
          ? `Files in this worktree compared with ${review.baseRef === "HEAD" ? "the last commit" : review.baseRef}${
              base && review.baseRef !== base && review.baseRef !== "HEAD" ? `. It merges into ${base}.` : "."
            }`
          : "The desktop has not compared this worktree yet."}
      </Text>
      {files.length === 0 ? (
        <Text style={[local.note, { color: palette.dim }]}>
          {review ? "No changed files." : "Open Changes to compare it."}
        </Text>
      ) : (
        <View style={[local.box, { borderColor: palette.border }]}>
          {files.map((file, index) => (
            <Tappable
              key={file.path}
              accessibilityRole="button"
              accessibilityLabel={`${file.path}, ${file.additions} added, ${file.deletions} removed`}
              accessibilityHint="Opens the diff"
              onPress={() => navigation.push({ name: "diff", worktreeId, path: file.path })}
              focusRadius={0}
              style={({ pressed }) => [
                local.file,
                index > 0 ? { borderTopColor: palette.separator, borderTopWidth: StyleSheet.hairlineWidth } : null,
                pressed ? { backgroundColor: palette.raised } : null,
              ]}
            >
              <Icon name="file" size={14} color={palette.muted} />
              <Text style={[local.filePath, { color: palette.text }]} numberOfLines={1}>
                {file.path}
              </Text>
              <Text style={local.size}>
                <Text style={{ color: palette.tones.green.ink }}>{`+${file.additions}`}</Text>
                <Text style={{ color: palette.tones.red.ink }}>{` −${file.deletions}`}</Text>
              </Text>
            </Tappable>
          ))}
        </View>
      )}
      <Button label="Open Changes" icon="diff" onPress={() => navigation.push({ name: "changes", worktreeId })} />
    </View>
  );
}

function useSmallText() {
  const chatText = useChatText();
  return { fontSize: chatText.fontSize - 1, lineHeight: chatText.lineHeight - 2 };
}

function Avatar({ login }: { login: string }) {
  return <AuthorAvatar login={login} size={22} />;
}

const local = StyleSheet.create({
  screen: { flex: 1 },
  head: { gap: space.sm + 2, paddingHorizontal: space.xl, paddingTop: space.sm, paddingBottom: space.md },
  title: { fontSize: 19, lineHeight: 26, fontWeight: "600", letterSpacing: -0.2 },
  byline: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: space.sm - 2, rowGap: space.xs },
  byText: { ...type.meta },
  branches: { flexDirection: "row", alignItems: "center", gap: 5, maxWidth: "100%", flexShrink: 1 },
  mono: { fontFamily: mono, fontSize: 12 },
  state: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    height: 22,
    paddingLeft: 6,
    paddingRight: 8,
    borderRadius: 6,
  },
  stateText: { ...type.caption, fontWeight: "600" },
  tabs: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
    paddingHorizontal: space.lg,
    paddingVertical: space.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  tab: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minHeight: 36,
    paddingHorizontal: space.md,
    borderRadius: radius.sm,
  },
  tabText: { ...type.footnote, fontWeight: "600" },
  tabCount: { minWidth: 20, paddingHorizontal: 6, borderRadius: 999, alignItems: "center" },
  tabCountText: { fontSize: 11, lineHeight: 17, fontVariant: ["tabular-nums"] },
  spacer: { flex: 1 },
  size: { fontFamily: mono, fontSize: 12, lineHeight: 16 },
  body: { gap: space.xl, paddingHorizontal: space.xl, paddingTop: space.lg },
  section: { gap: space.sm + 2 },
  sectionHead: { flexDirection: "row", alignItems: "center", gap: space.sm },
  sectionTitle: { ...type.meta, fontWeight: "600", flex: 1 },
  points: { flexDirection: "row", flexWrap: "wrap", columnGap: space.lg, rowGap: space.sm },
  point: { flexDirection: "row", alignItems: "center", gap: 4 },
  pointText: { ...type.footnote, fontWeight: "600" },
  note: { ...type.footnote },
  footnote: { ...type.caption, textAlign: "center" },
  caption: { ...type.caption },
  folded: { maxHeight: 240, overflow: "hidden" },
  box: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.md, overflow: "hidden" },
  boxList: { padding: 2 },
  check: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm + 2,
    minHeight: 40,
    paddingHorizontal: space.sm + 2,
    borderRadius: radius.sm,
  },
  checkName: { ...type.footnote, flex: 1 },
  checkState: { ...type.caption, fontWeight: "500" },
  logBusy: { flexDirection: "row", alignItems: "center", gap: space.sm, padding: space.sm + 2 },
  logWrap: { padding: space.sm },
  log: {
    margin: space.sm,
    marginTop: 0,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    padding: space.md,
    gap: space.xs,
  },
  logText: { fontFamily: mono, fontSize: 11.5, lineHeight: 16 },
  card: { padding: space.md, gap: space.sm },
  cardHead: { flexDirection: "row", alignItems: "center", gap: space.sm },
  threadHead: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    paddingHorizontal: space.md,
    paddingTop: space.md,
    paddingBottom: space.sm,
  },
  author: { ...type.footnote, fontWeight: "600", flex: 1 },
  path: { fontFamily: mono, fontSize: 12, flex: 1 },
  hunk: { flexGrow: 0 },
  hunkLines: { paddingHorizontal: space.md, paddingBottom: space.md },
  hunkLine: { fontFamily: mono, fontSize: 11.5, lineHeight: 16 },
  comment: { gap: space.sm, padding: space.md },
  authorChip: { flexDirection: "row", alignItems: "center", gap: 5 },
  file: { flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 44, paddingHorizontal: space.md },
  filePath: { fontFamily: mono, fontSize: 12.5, flex: 1 },
});
