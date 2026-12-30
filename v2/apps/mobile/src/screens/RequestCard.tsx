import {
  type ApprovalView,
  describeApproval,
  describeQuestions,
  type InputQuestion,
  type RequestChoice,
  type RequestField,
} from "@zli-v2/client-runtime";
import { isSecretCard, SecretRequestPayload, type ThreadRequestProjection } from "@zli-v2/contracts";
import { useMemo, useState } from "react";
import { ActivityIndicator, Linking, StyleSheet, Text, TextInput, View } from "react-native";

import { useLink, useMachine } from "../LinkContext.js";
import { storedOrder } from "../lib/bidi.js";
import { sendCommand } from "../lib/launch.js";
import { mono, radius, space, TAP, type, usePalette } from "../theme.js";
import { useSettled } from "../ui/Ask.js";
import { Button, Notice, Tappable } from "../ui/components.js";
import { Icon } from "../ui/Icon.js";
import { usePastedSecrets } from "../ui/PastedSecrets.js";
import { useLinkPart } from "../useLinkPart.js";

type Props = {
  request: ThreadRequestProjection;
  provider: string;
  /** Sits on the frame around the message box, which already has the card's color and corners. */
  docked?: boolean;
  /** Requests that wait behind this one. */
  more?: number;
  /** Whether the person is typing an answer. */
  onAnswering?: (answering: boolean) => void;
  /** One of the offered answers was picked. */
  onPick?: () => void;
};

/** The plain no and the plain yes, when a request has exactly those two and any others reach further. */
function plainPair(view: ApprovalView): [RequestChoice, RequestChoice] | undefined {
  const once = view.choices.filter((choice) => !choice.wider);
  const refuse = once.find((choice) => !choice.allows);
  const allow = once.find((choice) => choice.allows);
  return refuse && allow && once.length === 2 ? [refuse, allow] : undefined;
}

/** Short values sit beside their label; code and long text get the full width under it. */
function fitsBeside({ label, value }: RequestField): boolean {
  return label.length <= 11 && value.length <= 120 && !value.includes("\n");
}

/** An approval or question answered from the phone. */
export function RequestCard(props: Props) {
  return <Card key={props.request.requestId} {...props} />;
}

function Card({ request, provider, docked = false, more = 0, onAnswering, onPick }: Props) {
  const link = useLink();
  const palette = usePalette();
  const settled = useSettled();
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const approval = request.kind === "approval";

  const send = async (key: string, command: Record<string, unknown> & { type: string }) => {
    if (!settled()) return;
    setBusy(key);
    setError(undefined);
    const outcome = await sendCommand(link, command, "The answer did not reach the desktop. Try again.");
    // On success the request leaves the projection and this card unmounts.
    if (!outcome.ok) {
      setError(outcome.error);
      setBusy(undefined);
    }
  };

  return (
    <View
      style={[
        local.card,
        docked ? local.docked : [local.alone, { backgroundColor: palette.attention, borderColor: palette.border }],
      ]}
    >
      {approval ? (
        <Approval
          request={request}
          provider={provider}
          docked={docked}
          more={more}
          busy={busy}
          onChoose={(key, decision) =>
            void send(key, {
              type: "thread.respond",
              threadId: request.threadId,
              requestId: request.requestId,
              decision,
            })
          }
        />
      ) : isSecretCard(request.requestId) ? (
        <Secret
          request={request}
          docked={docked}
          more={more}
          busy={busy}
          onAnswering={onAnswering}
          onAnswer={(key, answer) =>
            void send(key, {
              type: "secrets.answer",
              threadId: request.threadId,
              requestId: request.requestId,
              ...answer,
            })
          }
        />
      ) : (
        <Questions
          request={request}
          busy={busy !== undefined}
          docked={docked}
          onAnswering={onAnswering}
          onPick={onPick}
          onSubmit={(answers) =>
            void send("answer", {
              type: "thread.user-input",
              threadId: request.threadId,
              requestId: request.requestId,
              answers,
            })
          }
        />
      )}
      {error ? <Notice tone="error" message={error} /> : null}
    </View>
  );
}

/** The value goes over the encrypted link to the desktop's sealed store, never into the chat. */
function Secret({
  request,
  docked,
  more,
  busy,
  onAnswering,
  onAnswer,
}: {
  request: ThreadRequestProjection;
  docked: boolean;
  more: number;
  busy: string | undefined;
  onAnswering: ((answering: boolean) => void) | undefined;
  onAnswer: (key: string, answer: { value?: string; keep?: boolean }) => void;
}) {
  const palette = usePalette();
  const machine = useMachine();
  const payload = useMemo(() => SecretRequestPayload.safeParse(request.payload), [request.payload]);
  const [value, setValue] = useState("");
  const [keep, setKeep] = useState(false);
  if (!payload.success) return null;
  const { name, reason, url, envFile } = payload.data.secret;
  const ask = (
    <View style={local.ask}>
      <View style={local.head}>
        <Text style={[local.lead, local.grow, { color: palette.muted }]}>Needs a secret</Text>
        {more > 0 ? <Text style={[local.count, { color: palette.muted }]}>{more} more after this</Text> : null}
      </View>
      <Text accessibilityRole="header" selectable style={[local.command, { color: palette.text }]}>
        {name}
      </Text>
      <Text style={[local.body, { color: palette.muted }]}>{reason}</Text>
    </View>
  );
  // The desktop does not pass secrets on from a phone to another computer.
  if (machine)
    return (
      <View style={local.content}>
        {ask}
        <Text style={[local.body, { color: palette.text }]}>
          Open this chat in ZLI on your computer to answer. The phone can't send secrets to {machine.name}.
        </Text>
      </View>
    );
  return (
    <View style={local.content}>
      {ask}
      {url ? (
        <Button
          raised={docked}
          label={`Get it from ${new URL(url).host}`}
          onPress={() => void Linking.openURL(url).catch(() => undefined)}
        />
      ) : null}
      <View style={[local.list, local.ownRow, { backgroundColor: palette.well, borderColor: palette.border }]}>
        <TextInput
          onFocus={() => onAnswering?.(true)}
          onBlur={() => onAnswering?.(false)}
          accessibilityLabel={name}
          value={value}
          onChangeText={setValue}
          placeholder="Paste the secret"
          placeholderTextColor={palette.dim}
          selectionColor={palette.accent}
          cursorColor={palette.accent}
          secureTextEntry
          autoCorrect={false}
          autoCapitalize="none"
          autoComplete="off"
          textContentType="oneTimeCode"
          style={[local.input, { color: palette.text }]}
        />
      </View>
      <Tappable
        accessibilityRole="checkbox"
        accessibilityState={{ checked: keep }}
        onPress={() => setKeep(!keep)}
        focusRadius={radius.round}
        style={local.keep}
      >
        <View
          style={[
            local.keepBox,
            { borderColor: keep ? palette.accent : palette.borderStrong },
            keep ? { backgroundColor: palette.accent } : null,
          ]}
        >
          {keep ? <Icon name="check" size={11} color={palette.accentInk} strokeWidth={3} /> : null}
        </View>
        <Text style={[local.body, local.grow, { color: palette.text }]}>
          Keep for this project. Otherwise ZLI deletes it after 24 hours.
        </Text>
      </Tappable>
      <Text style={[local.rowDetail, { color: palette.muted }]}>
        Saved encrypted on the desktop and kept out of the chat. Agents in this project can run commands with it.
        {envFile ? ` They can also write it to ${envFile}, where it stays unencrypted.` : ""}
      </Text>
      <View style={local.choicesRow}>
        <View style={local.choiceFlex}>
          <Button
            raised={docked}
            label="Decline"
            busy={busy === "decline"}
            disabled={busy === "save"}
            onPress={() => onAnswer("decline", {})}
          />
        </View>
        <View style={local.choiceFlex}>
          <Button
            label="Save secret"
            variant="primary"
            busy={busy === "save"}
            disabled={value.trim().length === 0 || busy === "decline"}
            onPress={() => onAnswer("save", { value, keep })}
          />
        </View>
      </View>
    </View>
  );
}

function Approval({
  request,
  provider,
  docked,
  more,
  busy,
  onChoose,
}: {
  request: ThreadRequestProjection;
  provider: string;
  docked: boolean;
  more: number;
  busy: string | undefined;
  onChoose: (key: string, decision: unknown) => void;
}) {
  const palette = usePalette();
  const view = useMemo(() => describeApproval(provider, request.payload), [provider, request.payload]);
  const [widerOpen, setWiderOpen] = useState(false);
  // One plain no and one plain yes answer most requests, so they sit together and the rest wait behind a tap.
  const pair = plainPair(view);
  const rest = pair ? view.choices.filter((choice) => choice.wider) : view.choices;
  // The command is what the person decides on, so it stands on its own under the title. Some agents also send it as the
  // title, which would show it twice.
  const command = view.fields[0]?.label === "Command" ? view.fields[0] : undefined;
  const details = command ? view.fields.slice(1) : view.fields;
  const title = command && view.title === command.value ? "Run a command" : view.title;
  const button = (choice: RequestChoice) => (
    <Button
      raised={docked}
      label={choice.label}
      variant={choice.tone}
      busy={busy === choice.key}
      disabled={busy !== undefined && busy !== choice.key}
      onPress={() => onChoose(choice.key, choice.decision)}
    />
  );
  return (
    <View style={local.content}>
      <View style={local.ask}>
        <View style={local.head}>
          <Text
            accessibilityRole="header"
            style={[command ? local.lead : local.title, local.grow, { color: command ? palette.muted : palette.text }]}
          >
            {storedOrder(title)}
          </Text>
          {more > 0 ? <Text style={[local.count, { color: palette.muted }]}>{more} more after this</Text> : null}
        </View>
        {command ? (
          <Text
            selectable
            accessibilityLabel={`Command: ${command.value}`}
            style={[local.command, { color: palette.text }]}
          >
            {storedOrder(command.value)}
          </Text>
        ) : null}
      </View>
      {details.map((field) => (
        <View key={field.label} style={fitsBeside(field) ? local.beside : local.field}>
          <Text style={[local.fieldLabel, fitsBeside(field) ? local.besideLabel : null, { color: palette.muted }]}>
            {field.label}
          </Text>
          <Text selectable style={[field.mono ? local.code : local.body, local.grow, { color: palette.text }]}>
            {field.mono ? storedOrder(field.value) : field.value}
          </Text>
        </View>
      ))}
      {view.silent ? (
        <Text style={[local.body, { color: palette.muted }]}>
          Nothing more came with this request. Check the last step in the chat before you answer.
        </Text>
      ) : null}
      {pair ? (
        <View style={local.choicesRow}>
          {pair.map((choice) => (
            <View key={choice.key} style={local.choiceFlex}>
              {button(choice)}
            </View>
          ))}
        </View>
      ) : null}
      {pair && rest.length > 0 ? (
        <Tappable
          accessibilityRole="button"
          accessibilityState={{ expanded: widerOpen }}
          onPress={() => setWiderOpen((open) => !open)}
          focusRadius={radius.sm}
          style={({ pressed }) => [local.more, pressed ? { opacity: 0.6 } : null]}
        >
          <Text style={[local.moreText, { color: palette.muted }]}>{widerOpen ? "Fewer choices" : "More choices"}</Text>
          <Icon name={widerOpen ? "chevronUp" : "chevronDown"} size={14} color={palette.muted} />
        </Tappable>
      ) : null}
      {pair && widerOpen ? (
        <View style={[local.list, { backgroundColor: palette.well, borderColor: palette.border }]}>
          {rest.map((choice, index) => (
            <Tappable
              key={choice.key}
              accessibilityRole="button"
              accessibilityLabel={choice.detail ? `${choice.label}, ${choice.detail}` : choice.label}
              accessibilityState={{ disabled: busy !== undefined, busy: busy === choice.key }}
              disabled={busy !== undefined}
              onPress={() => onChoose(choice.key, choice.decision)}
              focusRadius={radius.sm}
              style={({ pressed }) => [
                local.row,
                index > 0 ? [local.divided, { borderTopColor: palette.separator }] : null,
                pressed ? { backgroundColor: palette.overlay } : null,
              ]}
            >
              <View style={local.rowText}>
                <Text
                  style={[local.rowLabel, { color: choice.tone === "danger" ? palette.tones.red.ink : palette.text }]}
                >
                  {choice.label}
                </Text>
                {choice.detail ? (
                  <Text style={[local.rowDetail, { color: palette.muted }]}>{choice.detail}</Text>
                ) : null}
              </View>
              {busy === choice.key ? <ActivityIndicator size="small" color={palette.text} /> : null}
            </Tappable>
          ))}
        </View>
      ) : null}
      {pair ? null : (
        <View style={local.choices}>
          {rest.map((choice) => (
            <View key={choice.key} style={local.wider}>
              {button(choice)}
              {choice.detail ? <Text style={[local.widerText, { color: palette.muted }]}>{choice.detail}</Text> : null}
            </View>
          ))}
        </View>
      )}
    </View>
  );
}

function Questions({
  request,
  busy,
  docked,
  onAnswering,
  onPick,
  onSubmit,
}: {
  request: ThreadRequestProjection;
  busy: boolean;
  docked: boolean;
  onAnswering: ((answering: boolean) => void) | undefined;
  onPick: (() => void) | undefined;
  onSubmit: (answers: Record<string, string>) => void;
}) {
  const questions = useMemo(() => describeQuestions(request.payload), [request.payload]);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  // Typed words can match a choice on the way to a longer answer, so they stay in the field until one is picked.
  const [typed, setTyped] = useState<Record<string, boolean>>({});
  const [step, setStep] = useState(0);
  const last = Math.max(0, questions.length - 1);
  const at = Math.min(step, last);
  const current = questions[at];
  const currentAnswered = current ? (answers[current.id] ?? "").trim().length > 0 : false;
  const complete = questions.every((question) => (answers[question.id] ?? "").trim().length > 0);
  const set = (id: string, value: string, byTyping: boolean) => {
    setAnswers((currentAnswers) => ({ ...currentAnswers, [id]: value }));
    setTyped((currentTyped) => ({ ...currentTyped, [id]: byTyping }));
  };

  if (!current) return null;

  const multi = questions.length > 1;
  const count = `${at + 1} of ${questions.length}`;
  const sendLabel = multi ? "Send answers" : "Send answer";

  return (
    <View style={local.content}>
      <Question
        key={current.id}
        threadId={request.threadId}
        question={current}
        count={multi ? count : undefined}
        value={answers[current.id] ?? ""}
        typed={typed[current.id] ?? false}
        onChange={set}
        onAnswering={onAnswering}
        onPick={onPick}
      />

      {multi ? (
        <View style={local.choicesRow}>
          {at > 0 ? (
            <View style={local.choiceFlex}>
              <Button
                raised={docked}
                label="Back"
                variant="secondary"
                disabled={busy}
                onPress={() => setStep((index) => Math.max(0, index - 1))}
              />
            </View>
          ) : null}
          <View style={local.choiceFlex}>
            {at < last ? (
              <Button
                label="Next"
                variant="primary"
                disabled={!currentAnswered}
                {...(currentAnswered ? {} : { accessibilityHint: "Answer this question to continue" })}
                onPress={() => setStep((index) => Math.min(last, index + 1))}
              />
            ) : (
              <Button
                label={sendLabel}
                variant="primary"
                busy={busy}
                disabled={!complete}
                {...(complete ? {} : { accessibilityHint: "Answer every question first" })}
                onPress={() => onSubmit(answers)}
              />
            )}
          </View>
        </View>
      ) : (
        <Button
          label={sendLabel}
          variant="primary"
          busy={busy}
          disabled={!complete}
          {...(complete ? {} : { accessibilityHint: "Answer the question first" })}
          onPress={() => onSubmit(answers)}
        />
      )}
    </View>
  );
}

function Question({
  threadId,
  question,
  count,
  value,
  typed,
  onChange,
  onAnswering,
  onPick,
}: {
  threadId: string;
  question: InputQuestion;
  /** Which question this is, such as "1 of 3". */
  count: string | undefined;
  value: string;
  /** The value was typed, even when it reads the same as a choice. */
  typed: boolean;
  onChange: (id: string, value: string, byTyping: boolean) => void;
  onAnswering: ((answering: boolean) => void) | undefined;
  onPick: (() => void) | undefined;
}) {
  const palette = usePalette();
  const picked = typed ? undefined : question.options.find((option) => option.label === value)?.label;
  const own = picked === undefined && value.trim().length > 0;
  const lead = question.header && question.header !== question.question ? question.header : undefined;
  const projectId = useLinkPart(({ projection }) => {
    const worktreeId = projection?.threads.find((thread) => thread.threadId === threadId)?.worktreeId;
    return projection?.worktrees.find((worktree) => worktree.worktreeId === worktreeId)?.projectId;
  });
  const online = useLinkPart(({ state }) => state.kind === "online");
  const pastedSecrets = usePastedSecrets({
    draft: picked === undefined ? value : "",
    setDraft: (text) => onChange(question.id, text, true),
    projectId,
    masked: question.secret,
    online,
  });
  return (
    <View style={local.question} accessibilityRole="radiogroup" accessibilityLabel={question.question}>
      <View style={local.ask}>
        {lead || count ? (
          <View style={local.head}>
            <Text style={[local.lead, local.grow, { color: palette.muted }]}>{lead}</Text>
            {count ? <Text style={[local.count, { color: palette.muted }]}>{count}</Text> : null}
          </View>
        ) : null}
        <Text style={[local.title, { color: palette.text }]}>{question.question}</Text>
      </View>
      {question.options.length > 0 || question.allowOther ? (
        <View style={[local.list, { backgroundColor: palette.well, borderColor: palette.border }]}>
          {question.options.map((option, index) => {
            const checked = picked === option.label;
            return (
              <Tappable
                key={option.label}
                accessibilityRole="radio"
                accessibilityState={{ checked }}
                accessibilityLabel={option.description ? `${option.label}, ${option.description}` : option.label}
                onPress={() => {
                  onChange(question.id, option.label, false);
                  onPick?.();
                }}
                focusRadius={radius.sm}
                style={({ pressed }) => [
                  local.row,
                  index > 0 ? [local.divided, { borderTopColor: palette.separator }] : null,
                  checked || pressed ? { backgroundColor: palette.overlay } : null,
                ]}
              >
                <View style={local.rowText}>
                  <Text style={[local.rowLabel, { color: palette.text }]}>{option.label}</Text>
                  {option.description ? (
                    <Text style={[local.rowDetail, { color: palette.muted }]}>{option.description}</Text>
                  ) : null}
                </View>
                <View style={local.check}>
                  {checked ? <Icon name="check" size={18} color={palette.text} strokeWidth={2.25} /> : null}
                </View>
              </Tappable>
            );
          })}
          {question.allowOther ? (
            <View
              style={[
                local.ownRow,
                question.options.length > 0 ? [local.divided, { borderTopColor: palette.separator }] : null,
                own ? { backgroundColor: palette.overlay } : null,
              ]}
            >
              <TextInput
                accessibilityLabel={question.options.length > 0 ? "Or type your own answer" : "Your answer"}
                value={picked === undefined ? value : ""}
                onChangeText={pastedSecrets.onChangeText}
                editable={!pastedSecrets.holding}
                onFocus={() => onAnswering?.(true)}
                onBlur={() => onAnswering?.(false)}
                placeholder={question.options.length > 0 ? "Something else…" : "Type your answer…"}
                placeholderTextColor={palette.dim}
                selectionColor={palette.accent}
                cursorColor={palette.accent}
                secureTextEntry={question.secret}
                autoCorrect={!question.secret}
                autoCapitalize={question.secret ? "none" : "sentences"}
                style={[local.input, { color: palette.text }]}
              />
              <View style={local.check}>
                {own && question.options.length > 0 ? (
                  <Icon name="check" size={18} color={palette.text} strokeWidth={2.25} />
                ) : null}
              </View>
            </View>
          ) : null}
        </View>
      ) : null}
      {pastedSecrets.notice}
    </View>
  );
}

const local = StyleSheet.create({
  card: {
    borderRadius: 22,
    padding: space.lg,
    gap: space.md,
  },
  alone: { borderWidth: StyleSheet.hairlineWidth },
  docked: { paddingHorizontal: space.md + 2, paddingVertical: space.md },
  head: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm },
  grow: { flex: 1, minWidth: 0 },
  count: { ...type.meta, fontVariant: ["tabular-nums"] },
  content: { gap: space.md },
  ask: { gap: space.xs },
  lead: { ...type.meta },
  title: { ...type.body, fontWeight: "600", lineHeight: 22 },
  command: { fontFamily: mono, ...type.footnote },
  body: { ...type.footnote, lineHeight: 20 },
  field: { gap: space.xxs },
  beside: { flexDirection: "row", gap: space.md },
  besideLabel: { minWidth: 76, flexShrink: 0 },
  fieldLabel: { ...type.meta, lineHeight: 20 },
  code: { fontFamily: mono, ...type.meta, lineHeight: 20 },
  choices: { gap: space.md, paddingTop: 2 },
  wider: { gap: space.xs },
  widerText: { ...type.caption, textAlign: "center" },
  more: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: space.xs,
    minHeight: TAP,
    marginVertical: -space.sm,
  },
  moreText: { ...type.footnote, fontWeight: "500" },
  choicesRow: { flexDirection: "row", gap: space.sm, paddingTop: 2 },
  choiceFlex: { flex: 1 },
  keep: { flexDirection: "row", alignItems: "center", gap: space.sm + 2, minHeight: TAP },
  keepBox: { width: 18, height: 18, borderRadius: 5, borderWidth: 1.5, alignItems: "center", justifyContent: "center" },
  question: { gap: space.md },
  list: { borderRadius: radius.island, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  divided: { borderTopWidth: StyleSheet.hairlineWidth },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    minHeight: 48,
    paddingHorizontal: space.md + 2,
    paddingVertical: space.sm + 2,
  },
  rowText: { flex: 1, gap: 1 },
  rowLabel: { ...type.footnote, fontWeight: "500" },
  rowDetail: { ...type.meta },
  check: { width: 18, alignItems: "center" },
  ownRow: { flexDirection: "row", alignItems: "center", gap: space.md, paddingRight: space.md + 2 },
  input: {
    ...type.footnote,
    flex: 1,
    minHeight: 48,
    paddingLeft: space.md + 2,
    paddingVertical: space.sm + 2,
  },
});
