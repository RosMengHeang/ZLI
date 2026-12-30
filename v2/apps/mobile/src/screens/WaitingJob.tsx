import { jobCard } from "@zli-v2/client-runtime";
import { firstSentence, KEEP_GOING, type TaskProjection } from "@zli-v2/contracts";
import { StyleSheet, Text, View } from "react-native";

import { useLink } from "../LinkContext.js";
import { sendCommand } from "../lib/launch.js";
import { useNavigation } from "../navigation.js";
import { space, type, usePalette } from "../theme.js";
import { Button } from "../ui/components.js";

/** A job that waits on the person, over the message box of the chat it was started in. */
export function WaitingJob({
  task,
  buddyName,
  draft,
  online,
  onDraftSent,
  onDraftBack,
  onError,
}: {
  task: TaskProjection;
  /** In a group, whose job it is. */
  buddyName?: string | undefined;
  /** What the person typed, which can be sent as the answer. */
  draft: string;
  online: boolean;
  onDraftSent: () => void;
  /** The typed answer did not arrive, so it goes back in the box. */
  onDraftBack: (text: string) => void;
  onError: (error: string) => void;
}) {
  const link = useLink();
  const navigation = useNavigation();
  const palette = usePalette();
  const question = task.questions.find((entry) => !entry.answer);
  const typed = draft.trim();
  const { threadId } = task;
  const answer = async (text: string) => {
    if (!question) return false;
    const outcome = await sendCommand(
      link,
      { type: "task.question.answer", taskId: task.taskId, questionId: question.questionId, answer: text },
      "The answer did not reach the desktop.",
    );
    if (!outcome.ok) onError(outcome.error);
    return outcome.ok;
  };
  const keepGoing = async () => {
    const outcome = await sendCommand(
      link,
      { type: "task.revise", taskId: task.taskId, note: KEEP_GOING },
      "That did not reach the desktop.",
    );
    if (!outcome.ok) onError(outcome.error);
  };
  return (
    <View style={[local.card, { backgroundColor: palette.attention, borderColor: palette.border }]}>
      <Text style={[type.meta, { color: palette.tones.amber.ink, fontWeight: "600" }]}>
        {buddyName ? `${buddyName} needs you` : "Needs you"} · {task.goal.slice(0, 60)}
      </Text>
      <Text style={[type.body, { color: palette.text }]}>
        {question ? question.text : (task.needs?.text ?? "Waiting for your input.")}
      </Text>
      <View style={local.actions}>
        {question?.options?.map((option) => (
          <Button
            key={option}
            label={option}
            variant="secondary"
            disabled={!online}
            onPress={() => void answer(option)}
          />
        ))}
        {question && typed ? (
          <Button
            label="Send typed reply as answer"
            variant="primary"
            disabled={!online}
            onPress={() => {
              onDraftSent();
              void answer(typed).then((arrived) => {
                if (!arrived) onDraftBack(typed);
              });
            }}
          />
        ) : null}
        {threadId && jobCard(task, new Date()).canContinue ? (
          <Button
            label={KEEP_GOING}
            accessibilityLabel={`${KEEP_GOING}: ${firstSentence(task.goal, 100)}`}
            variant="primary"
            disabled={!online}
            onPress={() => void keepGoing()}
          />
        ) : null}
        {threadId ? (
          <Button
            label="Open job chat"
            variant="secondary"
            onPress={() => navigation.push({ name: "agent", threadId })}
          />
        ) : null}
      </View>
    </View>
  );
}

const local = StyleSheet.create({
  card: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 18, padding: space.md, gap: space.sm },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: space.xs },
});
