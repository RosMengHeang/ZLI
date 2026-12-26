import {
  baseName,
  durationLabel,
  exploreCounts,
  foldOutput,
  groupDuration,
  groupSteps,
  hiddenSizeLabel,
  lineTotal,
  plural,
  rowStatus,
  type StepRow,
  sourcesOf,
  stepDetail,
  stepDuration,
  stepState,
  thoughtLabel,
  trimOutput,
} from "@zli-v2/client-runtime";
import type { ThreadActivityProjection } from "@zli-v2/contracts";
import { memo, type ReactNode, useMemo, useState } from "react";
import { StyleSheet, Text, View } from "react-native";

import { useNavigation } from "../navigation.js";
import { mono, radius, space, type, usePalette } from "../theme.js";
import { ShimmerText, Tappable } from "../ui/components.js";
import { useCopy } from "../ui/copy.js";
import { Icon, type IconName } from "../ui/Icon.js";
import { SourceChips } from "../ui/Links.js";
import { Markdown } from "../ui/Markdown.js";
import { useChangedFile } from "../ui/useChangedFile.js";

type Activity = ThreadActivityProjection;

const KIND_ICON: Record<Activity["kind"], IconName> = {
  command: "terminal",
  "file-read": "eye",
  "file-edit": "pencil",
  search: "search",
  web: "globe",
  tool: "wrench",
  reasoning: "message",
};

/** More output than this is slow to lay out on a phone. The Copy button still takes all of it. */
const RENDER_LIMIT = 40_000;
const SMALL = { fontSize: 13, lineHeight: 19 } as const;

/** One turn's tool calls, grouped as on the desktop: lookups fold together, edits name the file, the rest opens. */
export const Steps = memo(function Steps({
  steps,
  worktreeId,
}: {
  steps: readonly Activity[];
  worktreeId: string | undefined;
}) {
  const rows = useMemo(() => groupSteps(steps), [steps]);
  return (
    <View style={local.list}>
      {rows.map((row) => (
        <Step key={row.key} row={row} worktreeId={worktreeId} />
      ))}
    </View>
  );
});

function Step({ row, worktreeId }: { row: StepRow; worktreeId: string | undefined }) {
  const palette = usePalette();
  if (row.kind === "explore") {
    const status = rowStatus(row.entries);
    const running = status === "running";
    const sources = sourcesOf(row.entries);
    return (
      <Opening
        icon="search"
        running={running}
        title={`${running ? "Exploring" : "Explored"} ${exploreCounts(row.entries)}`}
        status={status}
        time={running ? undefined : groupDuration(row.entries)}
        after={sources.length > 0 ? <SourceChips urls={sources} /> : null}
      >
        {() => (
          <View style={[local.children, { borderColor: palette.border }]}>
            {row.entries.map((entry) => (
              <OneStep key={entry.activityId} entry={entry} child />
            ))}
          </View>
        )}
      </Opening>
    );
  }
  if (row.kind === "thought") {
    const { entry } = row;
    const running = entry.status === "running";
    const { text } = entry;
    return (
      <Opening
        icon="message"
        running={running}
        title={running ? "Thinking" : thoughtLabel(entry)}
        status={entry.status}
      >
        {text ? () => <Markdown text={text} size={SMALL} color={palette.muted} /> : undefined}
      </Opening>
    );
  }
  if (row.entry.kind === "file-edit") return <EditStep entry={row.entry} worktreeId={worktreeId} />;
  return <OneStep entry={row.entry} />;
}

function OneStep({ entry, child = false }: { entry: Activity; child?: boolean }) {
  const detail = child ? entry.detail : stepDetail(entry);
  const opens = Boolean(detail || entry.input?.length);
  return (
    <Opening
      icon={KIND_ICON[entry.kind]}
      running={entry.status === "running"}
      title={entry.title}
      code={entry.kind === "command" && !entry.command}
      status={stepState(entry)}
      time={stepDuration(entry)}
      after={!child && entry.urls?.length ? <SourceChips urls={entry.urls} /> : null}
    >
      {opens
        ? () => (
            <View style={local.body}>
              {entry.input?.length ? <Inputs input={entry.input} /> : null}
              {detail ? <Output text={detail} /> : null}
            </View>
          )
        : undefined}
    </Opening>
  );
}

/** A step's line, and what it opens to when there is something to show. */
function Opening({
  icon,
  title,
  code = false,
  running,
  status,
  time,
  after,
  children,
}: {
  icon: IconName;
  title: string;
  code?: boolean;
  running: boolean;
  status: Activity["status"] | "denied";
  time?: number | undefined;
  /** Always shown under the line. */
  after?: ReactNode;
  children?: (() => ReactNode) | undefined;
}) {
  const palette = usePalette();
  const [open, setOpen] = useState(false);
  const took = durationLabel(time);
  const word = status === "denied" ? "Denied" : status === "failed" ? "Failed" : undefined;
  return (
    <View style={local.step}>
      <Tappable
        accessibilityRole={children ? "button" : "text"}
        accessibilityLabel={[title, word, took].filter(Boolean).join(", ")}
        {...(children ? { accessibilityState: { expanded: open } } : {})}
        disabled={!children}
        onPress={() => setOpen((value) => !value)}
        focusRadius={radius.sm}
        style={({ pressed }) => [local.row, pressed ? { opacity: 0.6 } : null]}
      >
        <Icon name={icon} size={15} color={word === "Failed" ? palette.tones.red.ink : palette.dim} />
        {running ? (
          <ShimmerText text={title} style={local.title} />
        ) : (
          <Text style={[local.title, code ? local.mono : null, { color: palette.muted }]} numberOfLines={open ? 4 : 1}>
            {title}
          </Text>
        )}
        <State word={word} time={took} />
        {children ? <Icon name={open ? "chevronUp" : "chevronDown"} size={12} color={palette.dim} /> : null}
      </Tappable>
      {open && children ? children() : null}
      {after}
    </View>
  );
}

function State({ word, time }: { word: string | undefined; time: string | undefined }) {
  const palette = usePalette();
  return (
    <>
      {word ? (
        <Text style={[local.word, { color: word === "Failed" ? palette.tones.red.ink : palette.tones.amber.ink }]}>
          {word}
        </Text>
      ) : null}
      {time ? <Text style={[local.time, { color: palette.dim }]}>{time}</Text> : null}
    </>
  );
}

/** An edit, with the lines it changed. It opens the diff while the file is among the worktree's changes. */
function EditStep({ entry, worktreeId }: { entry: Activity; worktreeId: string | undefined }) {
  const palette = usePalette();
  const navigation = useNavigation();
  const files = entry.files ?? [];
  const [first] = files;
  const changed = useChangedFile(worktreeId, first);
  const total = lineTotal(entry);
  const running = entry.status === "running";
  const state = stepState(entry);
  const word = state === "denied" ? "Denied" : state === "failed" ? "Failed" : undefined;
  const verb = `${running ? "Editing" : "Edited"}${total ? ` ${plural(total, "line", "lines")} in` : ""}`;
  return (
    <Tappable
      accessibilityRole={changed ? "button" : "text"}
      accessibilityLabel={`${verb} ${first ?? entry.title}${word ? `, ${word}` : ""}`}
      {...(changed ? { accessibilityHint: "Shows the diff" } : {})}
      disabled={!changed}
      onPress={() => {
        if (changed && worktreeId) navigation.push({ name: "diff", worktreeId, path: changed });
      }}
      focusRadius={radius.sm}
      style={({ pressed }) => [local.row, pressed ? { opacity: 0.6 } : null]}
    >
      <Icon name="pencil" size={15} color={word === "Failed" ? palette.tones.red.ink : palette.dim} />
      {first ? (
        <Text style={[local.title, { color: palette.muted }]} numberOfLines={1}>
          {`${verb} `}
          <Text style={[local.file, { color: palette.text }]}>{baseName(first)}</Text>
          {files.length > 1 ? ` and ${files.length - 1} more` : ""}
        </Text>
      ) : (
        <Text style={[local.title, { color: palette.muted }]} numberOfLines={1}>
          {entry.title}
        </Text>
      )}
      {entry.lines ? (
        <Text style={local.counts}>
          {entry.lines.added > 0 ? (
            <Text style={{ color: palette.tones.green.ink }}>{`+${entry.lines.added}`}</Text>
          ) : null}
          {entry.lines.removed > 0 ? (
            <Text style={{ color: palette.tones.red.ink }}>{` −${entry.lines.removed}`}</Text>
          ) : null}
        </Text>
      ) : null}
      <State word={word} time={durationLabel(stepDuration(entry))} />
      {changed ? <Icon name="chevronRight" size={12} color={palette.dim} /> : null}
    </Tappable>
  );
}

/** The arguments a tool was called with, one under another. A long value stays short until it is tapped. */
function Inputs({ input }: { input: NonNullable<Activity["input"]> }) {
  const palette = usePalette();
  const [full, setFull] = useState<ReadonlySet<number>>(new Set());
  return (
    <View style={local.inputs}>
      {input.map((item, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: a call's arguments never reorder.
        <View key={index} style={local.input}>
          <Text style={[local.key, { color: palette.dim }]}>{item.key}</Text>
          <Text
            selectable
            style={[local.value, { color: palette.muted }]}
            {...(full.has(index) ? {} : { numberOfLines: 3 })}
            onPress={() => setFull((known) => new Set(known).add(index))}
          >
            {item.value}
          </Text>
        </View>
      ))}
    </View>
  );
}

function Output({ text }: { text: string }) {
  const palette = usePalette();
  const [full, setFull] = useState(false);
  const { copied, copy } = useCopy();
  const done = copied === "output";
  const trim = trimOutput(text, RENDER_LIMIT);
  const fold = full ? undefined : foldOutput(trim ? `${trim.head}\n${trim.tail}` : text);
  const hidden = trim ? text.split("\n").length - 6 : fold?.hidden;
  const line = [local.output, { color: palette.muted }];
  return (
    <View style={[local.well, { backgroundColor: palette.well, borderColor: palette.border }]}>
      <Text selectable style={line}>
        {fold?.head ?? trim?.head ?? text}
      </Text>
      {fold ? (
        <Tappable
          accessibilityRole="button"
          accessibilityLabel={`Show ${hidden} more lines`}
          onPress={() => setFull(true)}
          hitSlop={6}
          focusRadius={radius.sm}
          style={({ pressed }) => [local.more, pressed ? { opacity: 0.6 } : null]}
        >
          <Text style={[local.moreText, { color: palette.link }]}>{`Show ${hidden} more lines`}</Text>
        </Tappable>
      ) : trim ? (
        <Text style={[local.moreText, { color: palette.dim }]}>
          {`Output trimmed, ${hiddenSizeLabel(trim.hidden)} hidden. Copy takes all of it.`}
        </Text>
      ) : null}
      {fold || trim ? (
        <Text selectable style={line}>
          {fold?.tail ?? trim?.tail}
        </Text>
      ) : null}
      <Tappable
        accessibilityRole="button"
        accessibilityLabel={done ? "Copied" : "Copy the output"}
        onPress={() => copy(text, "output")}
        hitSlop={8}
        focusRadius={radius.sm}
        style={({ pressed }) => [local.copy, { backgroundColor: pressed ? palette.overlay : palette.well }]}
      >
        <Icon name={done ? "check" : "copy"} size={13} color={done ? palette.tones.green.ink : palette.dim} />
      </Tappable>
    </View>
  );
}

const local = StyleSheet.create({
  list: { gap: 2 },
  step: { gap: 6 },
  row: { flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 34 },
  title: { ...type.meta, flex: 1, minWidth: 0 },
  mono: { fontFamily: mono },
  file: { fontFamily: mono, fontWeight: "500" },
  counts: { ...type.caption, fontFamily: mono, fontVariant: ["tabular-nums"] },
  word: { ...type.caption, fontWeight: "600" },
  time: { ...type.caption, fontVariant: ["tabular-nums"] },
  children: { borderLeftWidth: 1.5, marginLeft: 7, paddingLeft: space.md },
  body: { gap: space.sm, paddingBottom: space.xs },
  inputs: { gap: 6 },
  input: { gap: 1 },
  key: { ...type.caption, fontFamily: mono },
  value: { ...type.caption, fontFamily: mono },
  well: {
    gap: 4,
    padding: 10,
    paddingRight: 38,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
  },
  output: { fontFamily: mono, fontSize: 11.5, lineHeight: 16 },
  more: { alignSelf: "flex-start", minHeight: 24, justifyContent: "center" },
  moreText: { ...type.caption, fontWeight: "500" },
  copy: {
    position: "absolute",
    top: 4,
    right: 4,
    width: 28,
    height: 28,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 6,
  },
});
