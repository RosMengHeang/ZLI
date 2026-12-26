import type { PhoneRun, PhoneRunGroup } from "@zli-v2/contracts";
import { type ReactNode, useEffect, useState } from "react";
import { ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useLink, useLinkSnapshot, useLiveLine } from "../LinkContext.js";
import {
  checksCell,
  costLabel,
  firstShown,
  keepWarning,
  LEAD_LABEL,
  runLeads,
  runStatus,
  timeLabel,
} from "../lib/runs.js";
import { formatTokens } from "../lib/usage.js";
import { type Tone, threadMessages } from "../lib/views.js";
import { useNavigation } from "../navigation.js";
import { mono, radius, space, TAP, type, useChatText, usePalette } from "../theme.js";
import { Button, EmptyState, Header, Notice, Sheet, Tappable } from "../ui/components.js";
import { Markdown } from "../ui/Markdown.js";
import { ModelMark, ProviderMark } from "../ui/ProviderMark.js";
import { ConnectionBanner } from "./ConnectionBanner.js";
import { RunSign } from "./RunRows.js";
import { useInterrupt } from "./useInterrupt.js";

const HEAD = 60;
const CELL = 32;

type Cell = { text: string | undefined; tone?: Tone | undefined; best?: boolean };

/** The runs of one message side by side, and under them the picked run's answer and what to do with it. */
export function CompareRunsScreen({ groupId }: { groupId: string }) {
  const navigation = useNavigation();
  const link = useLink();
  const { state, runs: groups, projection } = useLinkSnapshot();
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const [chosen, setChosen] = useState<string>();
  const [asking, setAsking] = useState<PhoneRun>();
  const [keeping, setKeeping] = useState(false);
  const [error, setError] = useState<string>();
  const group = groups?.find((entry) => entry.groupId === groupId);
  const run = group && (group.runs.find((entry) => entry.sessionId === chosen) ?? firstShown(group));
  const thread = projection?.threads.find((entry) => entry.threadId === run?.threadId);
  const { interrupting, interrupt } = useInterrupt(thread, setError);
  const online = state.kind === "online";

  const waiting = new Set<string>([
    ...(projection?.requests ?? []).map((request) => request.threadId),
    ...(projection?.threads ?? []).filter((entry) => entry.status === "waiting").map((entry) => entry.threadId),
  ]);
  const asks = (entry: PhoneRun) => entry.threadId !== undefined && waiting.has(entry.threadId);

  const keep = async (kept: PhoneRun) => {
    if (!kept.threadId) return;
    setAsking(undefined);
    setError(undefined);
    setKeeping(true);
    const answer = await link.keepRun(groupId, kept.threadId);
    setKeeping(false);
    if (answer.error) setError(answer.error);
    else navigation.replace({ name: "agent", threadId: kept.threadId });
  };

  const problem = error ? (
    <Notice tone="error" message={error} action={{ label: "Dismiss", onPress: () => setError(undefined) }} />
  ) : null;
  const warning = group && asking ? keepWarning(group, asking) : undefined;
  const threadId = run?.threadId;
  const worktreeId = run?.worktreeId;

  return (
    <View style={[local.screen, { backgroundColor: palette.canvas }]}>
      <Header
        title={group ? `Compare ${group.runs.length} runs` : "Compare runs"}
        {...(group ? { subtitle: group.prompt.trim().split(/\r?\n/u)[0] } : {})}
        onBack={navigation.back}
      />
      <ConnectionBanner />
      {group && run ? (
        <>
          <ScrollView contentContainerStyle={local.content}>
            {problem}
            <RunTable group={group} shown={run} asks={asks} onShow={(entry) => setChosen(entry.sessionId)} />
            {group.verdict ? <Verdict verdict={group.verdict} runs={group.runs} /> : null}
            <RunDetail
              key={run.sessionId}
              run={run}
              asks={asks(run)}
              leads={Object.entries(runLeads(group.runs)).flatMap(([lead, number]) =>
                number === run.number ? [LEAD_LABEL[lead as keyof typeof LEAD_LABEL]] : [],
              )}
              answer={
                projection && threadId
                  ? threadMessages(projection, threadId).findLast(
                      (message) => message.role === "assistant" && message.text.trim(),
                    )?.text
                  : undefined
              }
            />
          </ScrollView>
          <View
            style={[
              local.dock,
              {
                paddingBottom: insets.bottom + space.sm,
                backgroundColor: palette.canvas,
                borderTopColor: palette.separator,
              },
            ]}
          >
            <Button
              label="Diff"
              disabled={!worktreeId}
              accessibilityLabel={`View diff of run ${run.number}`}
              onPress={() =>
                worktreeId
                  ? navigation.push({ name: "changes", worktreeId, ...(threadId ? { threadId } : {}) })
                  : undefined
              }
            />
            <Button
              label="Chat"
              disabled={!threadId}
              accessibilityLabel={`Open the chat of run ${run.number}`}
              onPress={() => (threadId ? navigation.push({ name: "agent", threadId }) : undefined)}
            />
            {run.state === "running" ? (
              <Button
                label={`Stop run ${run.number}`}
                grow
                disabled={!online || thread?.status !== "working"}
                busy={interrupting}
                busyLabel="Stopping"
                accessibilityHint="Ends its work so you can compare without waiting for it."
                onPress={interrupt}
              />
            ) : (
              <Button
                label={`Keep run ${run.number}`}
                variant="primary"
                grow
                disabled={!online || !threadId}
                busy={keeping}
                busyLabel="Keeping"
                accessibilityHint="Asks first, then deletes the other runs."
                onPress={() => setAsking(run)}
              />
            )}
          </View>
        </>
      ) : keeping ? (
        <EmptyState busy title="Deleting the other runs" />
      ) : (
        <>
          {problem ? <View style={local.content}>{problem}</View> : null}
          <EmptyState
            title="These runs are gone"
            message="One was kept, or they were deleted on the desktop."
            action={{ label: "Back", onPress: navigation.back }}
          />
        </>
      )}
      <Sheet
        visible={asking !== undefined}
        title={asking ? `Keep run ${asking.number}?` : undefined}
        onClose={() => setAsking(undefined)}
      >
        <View style={local.confirm}>
          <Text style={[local.warning, { color: palette.text }]}>{warning?.message}</Text>
          {warning?.branches.map((branch) => (
            <Text key={branch} style={[local.branch, { color: palette.muted }]}>
              {branch}
            </Text>
          ))}
          <View style={local.buttons}>
            <Button label="Cancel" variant="quiet" grow onPress={() => setAsking(undefined)} />
            <Button
              label={`Keep run ${asking?.number ?? ""}`}
              variant="primary"
              grow
              disabled={!online}
              onPress={() => (asking ? void keep(asking) : undefined)}
            />
          </View>
        </View>
      </Sheet>
    </View>
  );
}

/** A column per run, so each number reads across. Tapping a column shows that run below. */
function RunTable({
  group,
  shown,
  asks,
  onShow,
}: {
  group: PhoneRunGroup;
  shown: PhoneRun;
  asks: (run: PhoneRun) => boolean;
  onShow: (run: PhoneRun) => void;
}) {
  const palette = usePalette();
  const leads = runLeads(group.runs);
  // A row nobody has a number for only takes space.
  const rows: { label: string; cell: (run: PhoneRun) => Cell }[] = [
    {
      label: "Time",
      cell: (run: PhoneRun) => ({
        text: run.durationMs === undefined ? undefined : timeLabel(run).replace(" min", "m").replace(" s", "s"),
        best: leads.fastest === run.number,
      }),
    },
    {
      label: "Cost",
      cell: (run: PhoneRun) => ({
        text: run.costUsd === undefined ? undefined : costLabel(run.costUsd).replace("Under ", "<"),
        best: leads.cheapest === run.number,
      }),
    },
    {
      label: "Tokens",
      cell: (run: PhoneRun) => ({ text: run.tokens === undefined ? undefined : formatTokens(run.tokens) }),
    },
    { label: "Files", cell: (run: PhoneRun) => ({ text: run.state === "running" ? undefined : String(run.files) }) },
    {
      label: "Lines",
      cell: (run: PhoneRun) => ({
        text: run.files > 0 ? `+${run.additions} −${run.deletions}` : undefined,
        best: leads.smallest === run.number,
      }),
    },
    {
      label: "Checks",
      cell: (run: PhoneRun) => ({
        text: checksCell(run.checks),
        tone: run.checks?.failed ? ("red" as const) : ("green" as const),
      }),
    },
  ].filter(({ cell }) => group.runs.some((run) => cell(run).text !== undefined));

  return (
    <View style={[local.table, { backgroundColor: palette.surface, borderColor: palette.border }]}>
      <View style={local.labels} importantForAccessibility="no-hide-descendants" accessibilityElementsHidden>
        <View style={{ height: HEAD }} />
        {rows.map(({ label }) => (
          <View key={label} style={local.cell}>
            <Text style={[local.label, { color: palette.muted }]}>{label}</Text>
          </View>
        ))}
      </View>
      {group.runs.map((run) => {
        const picked = run.sessionId === shown.sessionId;
        const status = runStatus(run.state, asks(run));
        return (
          <Tappable
            key={run.sessionId}
            accessibilityRole="button"
            accessibilityState={{ selected: picked }}
            accessibilityLabel={[
              `Run ${run.number}, ${run.agent}, ${status.label}`,
              ...rows.map(({ label, cell }) => `${label} ${cell(run).text ?? "unknown"}`),
            ].join(", ")}
            onPress={() => onShow(run)}
            focusRadius={radius.md}
            style={({ pressed }) => [local.column, picked || pressed ? { backgroundColor: palette.overlay } : null]}
          >
            <View style={local.head}>
              <ProviderMark provider={run.provider ?? "unknown"} size={20} color={palette.text} />
              <View style={local.sign}>
                <Text
                  style={[local.number, { color: picked ? palette.text : palette.muted }]}
                >{`Run ${run.number}`}</Text>
                <RunSign state={run.state} asks={asks(run)} />
              </View>
            </View>
            {rows.map(({ label, cell }) => {
              const { text, tone, best } = cell(run);
              const ink = text === undefined ? palette.dim : tone ? palette.tones[tone].ink : palette.text;
              return (
                <View key={label} style={local.cell}>
                  <Text
                    style={[local.value, best ? local.best : null, { color: ink }]}
                    numberOfLines={1}
                    adjustsFontSizeToFit
                    minimumFontScale={0.75}
                  >
                    {text ?? "–"}
                  </Text>
                </View>
              );
            })}
          </Tappable>
        );
      })}
    </View>
  );
}

function Block({ title, children }: { title: string; children: ReactNode }) {
  const palette = usePalette();
  return (
    <View style={local.block}>
      <Text accessibilityRole="header" style={[local.blockTitle, { color: palette.muted }]}>
        {title}
      </Text>
      {children}
    </View>
  );
}

function Verdict({ verdict, runs }: { verdict: NonNullable<PhoneRunGroup["verdict"]>; runs: readonly PhoneRun[] }) {
  const size = useChatText();
  const picked = runs.find((run) => run.sessionId === verdict.sessionId);
  return (
    <Block title={picked ? `The reviewer picked run ${picked.number}` : "What the reviewer said"}>
      <Markdown text={verdict.text} size={size} />
    </Block>
  );
}

function RunDetail({
  run,
  asks,
  leads,
  answer,
}: {
  run: PhoneRun;
  asks: boolean;
  leads: readonly string[];
  answer: string | undefined;
}) {
  const link = useLink();
  const palette = usePalette();
  const size = useChatText();
  const { threadId } = run;
  const live = useLiveLine(threadId ?? "");
  // The desktop sends a chat's steps only once a phone looks at it.
  useEffect(() => {
    if (threadId) link.viewThread(threadId);
  }, [link, threadId]);
  const facts = [...(run.approach ? [run.approach] : []), ...leads].join(" · ");
  return (
    <>
      <View style={local.who}>
        <View style={local.agent}>
          <Text style={[local.agentName, { color: palette.text }]} numberOfLines={1}>
            {run.agent}
          </Text>
          <ModelMark id={run.model} label={run.modelLabel} size={14} color={palette.muted} />
          <Text style={[local.model, { color: palette.muted }]} numberOfLines={1}>
            {run.modelLabel}
          </Text>
        </View>
        {facts ? <Text style={[local.facts, { color: palette.text }]}>{facts}</Text> : null}
        {run.branch ? (
          <Text style={[local.branch, { color: palette.muted }]} numberOfLines={1} ellipsizeMode="middle">
            {run.branch}
          </Text>
        ) : null}
      </View>
      {run.state === "running" ? (
        <Block title="Now">
          <Text style={[size, { color: asks ? palette.tones.amber.ink : palette.text }]}>
            {asks ? "Waiting for your answer. Open its chat to reply." : (live ?? "Starting")}
          </Text>
        </Block>
      ) : (
        <Block title="Answer">
          {answer ? (
            <Markdown text={answer} size={size} threadId={threadId} worktreeId={run.worktreeId} />
          ) : (
            <Text style={[size, { color: palette.muted }]}>
              {run.state === "failed" ? "It failed before it answered." : "It did not write an answer."}
            </Text>
          )}
        </Block>
      )}
    </>
  );
}

const local = StyleSheet.create({
  screen: { flex: 1 },
  content: { paddingHorizontal: space.md, paddingTop: space.xs, paddingBottom: space.xl, gap: space.lg },
  table: {
    flexDirection: "row",
    padding: space.xs,
    borderRadius: radius.island,
    borderWidth: StyleSheet.hairlineWidth,
  },
  labels: { width: 60, paddingLeft: space.sm, paddingBottom: space.xs },
  column: { flex: 1, minWidth: 0, paddingHorizontal: space.xs, paddingBottom: space.xs, borderRadius: radius.md },
  head: { height: HEAD, alignItems: "center", justifyContent: "center", gap: space.xs },
  sign: { flexDirection: "row", alignItems: "center", gap: 3 },
  number: { ...type.caption, fontWeight: "600", fontVariant: ["tabular-nums"] },
  cell: { height: CELL, justifyContent: "center" },
  label: { ...type.meta },
  value: { ...type.meta, textAlign: "center", fontVariant: ["tabular-nums"] },
  best: { fontWeight: "700" },
  who: { paddingHorizontal: space.xs, gap: space.xxs },
  agent: { flexDirection: "row", alignItems: "center", gap: 6 },
  agentName: { ...type.headline, fontWeight: "600", flexShrink: 1 },
  model: { ...type.footnote, flexShrink: 1, minWidth: 0 },
  facts: { ...type.footnote },
  branch: { ...type.caption, fontFamily: mono },
  block: { paddingHorizontal: space.xs, gap: space.xs },
  blockTitle: { ...type.meta, fontWeight: "600" },
  dock: {
    flexDirection: "row",
    gap: space.sm,
    minHeight: TAP,
    paddingHorizontal: space.md,
    paddingTop: space.sm,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  buttons: { flexDirection: "row", gap: space.sm },
  confirm: { paddingHorizontal: space.md, paddingBottom: space.sm, gap: space.md },
  warning: { ...type.body },
});
