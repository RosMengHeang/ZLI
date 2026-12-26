import { describeApproval, describeQuestions, type InputQuestion } from "@zli-v2/client-runtime";
import { isSecretCard, SecretRequestPayload, type ThreadRequestProjection } from "@zli-v2/contracts";
import { useMemo, useState } from "react";
import { Linking, StyleSheet, Text, TextInput, View } from "react-native";

import { useLink, useLinkSnapshot } from "../LinkContext.js";
import { storedOrder } from "../lib/bidi.js";
import { sendCommand } from "../lib/launch.js";
import { mono, radius, space, TAP, type, usePalette } from "../theme.js";
import { Button, Notice, StatusDot, Tappable } from "../ui/components.js";
import { Icon } from "../ui/Icon.js";
import { usePastedSecrets } from "../ui/PastedSecrets.js";

/** A calm, native approval or question card answered directly from the phone. */
export function RequestCard({ request, provider }: { request: ThreadRequestProjection; provider: string }) {
  const link = useLink();
  const palette = usePalette();
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const approval = request.kind === "approval";

  const send = async (key: string, command: Record<string, unknown> & { type: string }) => {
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
    <View style={[local.card, { backgroundColor: palette.surface, borderColor: palette.border }]}>
      {approval ? (
        <>
          <View style={local.head}>
            <View style={[local.badge, { backgroundColor: palette.tones.amber.soft }]}>
              <StatusDot tone="amber" />
              <Text style={[local.badgeText, { color: palette.tones.amber.ink }]}>Needs approval</Text>
            </View>
          </View>
          <Approval
            request={request}
            provider={provider}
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
        </>
      ) : isSecretCard(request.requestId) ? (
        <Secret
          request={request}
          busy={busy}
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
  busy,
  onAnswer,
}: {
  request: ThreadRequestProjection;
  busy: string | undefined;
  onAnswer: (key: string, answer: { value?: string; keep?: boolean }) => void;
}) {
  const palette = usePalette();
  const payload = useMemo(() => SecretRequestPayload.safeParse(request.payload), [request.payload]);
  const [value, setValue] = useState("");
  const [keep, setKeep] = useState(false);
  if (!payload.success) return null;
  const { name, reason, url, envFile } = payload.data.secret;
  return (
    <View style={local.content}>
      <View style={local.head}>
        <View style={[local.badge, { backgroundColor: palette.tones.amber.soft }]}>
          <StatusDot tone="amber" />
          <Text style={[local.badgeText, { color: palette.tones.amber.ink }]}>Needs a secret</Text>
        </View>
      </View>
      <Text accessibilityRole="header" style={[local.title, { color: palette.text }]}>
        {name}
      </Text>
      <Text style={[local.body, { color: palette.muted }]}>{reason}</Text>
      {url ? (
        <Button
          label={`Get it from ${new URL(url).host}`}
          onPress={() => void Linking.openURL(url).catch(() => undefined)}
        />
      ) : null}
      <TextInput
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
        style={[local.input, { color: palette.text, backgroundColor: palette.well, borderColor: palette.border }]}
      />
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
        <Text style={[local.optionText, local.body, { color: palette.text }]}>
          Keep for this project. Otherwise ZLI deletes it after 24 hours.
        </Text>
      </Tappable>
      <Text style={[local.optionDesc, { color: palette.muted }]}>
        Saved encrypted on the desktop and kept out of the chat. Agents in this project can run commands with it.
        {envFile ? ` They can also write it to ${envFile}, where it stays unencrypted.` : ""}
      </Text>
      <View style={local.choicesRow}>
        <View style={local.choiceFlex}>
          <Button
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
  busy,
  onChoose,
}: {
  request: ThreadRequestProjection;
  provider: string;
  busy: string | undefined;
  onChoose: (key: string, decision: unknown) => void;
}) {
  const palette = usePalette();
  const view = useMemo(() => describeApproval(provider, request.payload), [provider, request.payload]);
  const sideBySide = view.choices.length === 2;
  return (
    <View style={local.content}>
      <Text accessibilityRole="header" style={[local.title, { color: palette.text }]}>
        {storedOrder(view.title)}
      </Text>
      {view.fields.map((field) => (
        <View key={field.label} style={local.field}>
          <Text style={[local.fieldLabel, { color: palette.dim }]}>{field.label}</Text>
          {field.mono ? (
            <View style={[local.codeBox, { backgroundColor: palette.well, borderColor: palette.border }]}>
              <Text selectable style={[local.code, { color: palette.text }]}>
                {storedOrder(field.value)}
              </Text>
            </View>
          ) : (
            <Text selectable style={[local.body, { color: palette.text }]}>
              {field.value}
            </Text>
          )}
        </View>
      ))}
      {view.silent ? (
        <Text style={[local.body, { color: palette.muted }]}>
          Nothing more came with this request. Check the last step in the chat before you answer.
        </Text>
      ) : null}
      <View style={sideBySide ? local.choicesRow : local.choices}>
        {view.choices.map((choice) => (
          <View key={choice.key} style={sideBySide ? local.choiceFlex : null}>
            <Button
              label={choice.label}
              variant={choice.tone}
              busy={busy === choice.key}
              disabled={busy !== undefined && busy !== choice.key}
              onPress={() => onChoose(choice.key, choice.decision)}
            />
          </View>
        ))}
      </View>
    </View>
  );
}

function Questions({
  request,
  busy,
  onSubmit,
}: {
  request: ThreadRequestProjection;
  busy: boolean;
  onSubmit: (answers: Record<string, string>) => void;
}) {
  const palette = usePalette();
  const questions = useMemo(() => describeQuestions(request.payload), [request.payload]);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [step, setStep] = useState(0);
  const last = Math.max(0, questions.length - 1);
  const at = Math.min(step, last);
  const current = questions[at];
  const currentAnswered = current ? (answers[current.id] ?? "").trim().length > 0 : false;
  const complete = questions.every((question) => (answers[question.id] ?? "").trim().length > 0);
  const set = (id: string, value: string) => setAnswers((currentAnswers) => ({ ...currentAnswers, [id]: value }));

  if (!current) return null;

  const multi = questions.length > 1;
  const count = `${at + 1} of ${questions.length}`;
  const sendLabel = multi ? "Send answers" : "Send answer";

  return (
    <View style={local.content}>
      <View style={local.head}>
        <View style={[local.badge, { backgroundColor: palette.tones.amber.soft }]}>
          <StatusDot tone="amber" />
          <Text style={[local.badgeText, { color: palette.tones.amber.ink }]}>Question</Text>
        </View>
        {multi ? (
          <View style={local.stepMeta}>
            <Text style={[local.stepCount, { color: palette.muted }]}>{count}</Text>
            <View style={local.stepDots}>
              {questions.map((item, index) => {
                const answered = (answers[item.id] ?? "").trim().length > 0;
                const active = index === at;
                return (
                  <Tappable
                    key={item.id}
                    accessibilityRole="button"
                    accessibilityLabel={`Question ${index + 1} of ${questions.length}`}
                    onPress={() => setStep(index)}
                    hitSlop={6}
                    focusRadius={radius.round}
                    style={local.stepDotHit}
                  >
                    <View
                      style={[
                        local.stepDot,
                        {
                          width: active ? 18 : 6,
                          backgroundColor: active
                            ? palette.primary
                            : answered
                              ? palette.tones.amber.ink
                              : palette.borderStrong,
                        },
                      ]}
                    />
                  </Tappable>
                );
              })}
            </View>
          </View>
        ) : null}
      </View>

      <Question
        key={current.id}
        threadId={request.threadId}
        question={current}
        value={answers[current.id] ?? ""}
        onChange={set}
      />

      {multi ? (
        <View style={local.choicesRow}>
          {at > 0 ? (
            <View style={local.choiceFlex}>
              <Button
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
  value,
  onChange,
}: {
  threadId: string;
  question: InputQuestion;
  value: string;
  onChange: (id: string, value: string) => void;
}) {
  const palette = usePalette();
  const [focused, setFocused] = useState(false);
  const picked = question.options.some((option) => option.label === value);
  const { projection, state } = useLinkSnapshot();
  const worktreeId = projection?.threads.find((thread) => thread.threadId === threadId)?.worktreeId;
  const pastedSecrets = usePastedSecrets({
    draft: picked ? "" : value,
    setDraft: (text) => onChange(question.id, text),
    projectId: projection?.worktrees.find((worktree) => worktree.worktreeId === worktreeId)?.projectId,
    masked: question.secret,
    online: state.kind === "online",
  });
  return (
    <View style={local.question} accessibilityRole="radiogroup" accessibilityLabel={question.question}>
      {question.header && question.header !== question.question ? (
        <Text style={[local.fieldLabel, { color: palette.dim }]}>{question.header}</Text>
      ) : null}
      <Text style={[local.title, { color: palette.text }]}>{question.question}</Text>
      {question.options.length > 0 ? (
        <View style={local.options}>
          {question.options.map((option) => {
            const checked = value === option.label;
            return (
              <Tappable
                key={option.label}
                accessibilityRole="radio"
                accessibilityState={{ checked }}
                accessibilityLabel={option.description ? `${option.label}, ${option.description}` : option.label}
                onPress={() => onChange(question.id, option.label)}
                focusRadius={14}
                style={({ pressed }) => [
                  local.option,
                  {
                    backgroundColor: checked ? palette.well : pressed ? palette.raised : "transparent",
                    borderColor: checked ? palette.accent : palette.border,
                  },
                ]}
              >
                <View
                  style={[
                    local.radio,
                    {
                      borderColor: checked ? palette.accent : palette.borderStrong,
                      backgroundColor: checked ? palette.accent : "transparent",
                    },
                  ]}
                >
                  {checked ? <Icon name="check" size={11} color={palette.accentInk} strokeWidth={3} /> : null}
                </View>
                <View style={local.optionText}>
                  <Text style={[local.optionLabel, { color: palette.text, fontWeight: checked ? "600" : "500" }]}>
                    {option.label}
                  </Text>
                  {option.description ? (
                    <Text style={[local.optionDesc, { color: palette.muted }]}>{option.description}</Text>
                  ) : null}
                </View>
              </Tappable>
            );
          })}
        </View>
      ) : null}
      {pastedSecrets.notice}
      {question.allowOther ? (
        <TextInput
          accessibilityLabel={question.options.length > 0 ? "Or type your own answer" : "Your answer"}
          value={picked ? "" : value}
          onChangeText={pastedSecrets.onChangeText}
          editable={!pastedSecrets.holding}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          placeholder={question.options.length > 0 ? "Or type your own answer…" : "Type your answer…"}
          placeholderTextColor={palette.dim}
          selectionColor={palette.accent}
          cursorColor={palette.accent}
          secureTextEntry={question.secret}
          autoCorrect={!question.secret}
          autoCapitalize={question.secret ? "none" : "sentences"}
          style={[
            local.input,
            {
              color: palette.text,
              backgroundColor: palette.well,
              borderColor: focused ? palette.accent : palette.border,
            },
          ]}
        />
      ) : null}
    </View>
  );
}

const local = StyleSheet.create({
  card: {
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    padding: space.lg,
    gap: space.md,
    shadowColor: "#000",
    shadowOpacity: 0.05,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 },
    elevation: 2,
  },
  head: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm },
  badge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: radius.round,
  },
  badgeText: { ...type.caption, fontWeight: "600" },
  content: { gap: space.md },
  title: { ...type.body, fontWeight: "600", lineHeight: 22 },
  body: { ...type.footnote, lineHeight: 20 },
  field: { gap: 5 },
  fieldLabel: { ...type.caption, fontWeight: "600" },
  codeBox: {
    paddingHorizontal: space.md,
    paddingVertical: space.sm + 2,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  code: { fontFamily: mono, ...type.meta, lineHeight: 19 },
  choices: { gap: space.sm, paddingTop: 2 },
  stepMeta: { alignItems: "flex-end", gap: 3 },
  stepCount: { ...type.caption, fontWeight: "600", fontVariant: ["tabular-nums"] },
  stepDots: { flexDirection: "row", alignItems: "center", gap: 5 },
  stepDotHit: { paddingVertical: 4 },
  stepDot: { height: 6, borderRadius: 3 },
  choicesRow: { flexDirection: "row", gap: space.sm, paddingTop: 2 },
  choiceFlex: { flex: 1 },
  keep: { flexDirection: "row", alignItems: "center", gap: space.sm + 2, minHeight: TAP },
  keepBox: { width: 18, height: 18, borderRadius: 5, borderWidth: 1.5, alignItems: "center", justifyContent: "center" },
  question: { gap: space.sm + 2 },
  options: { gap: space.xs + 2 },
  option: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: space.sm + 2,
    minHeight: TAP,
    paddingHorizontal: space.md,
    paddingVertical: space.sm + 2,
    borderRadius: 14,
    borderWidth: 1,
  },
  radio: {
    width: 18,
    height: 18,
    borderRadius: 9,
    borderWidth: 1.5,
    alignItems: "center",
    justifyContent: "center",
    marginTop: 2,
  },
  optionText: { flex: 1, gap: 2 },
  optionLabel: { ...type.footnote },
  optionDesc: { ...type.caption, lineHeight: 17 },
  input: {
    minHeight: TAP,
    paddingHorizontal: space.md,
    paddingVertical: 10,
    borderRadius: 14,
    borderWidth: 1,
    ...type.footnote,
  },
});
