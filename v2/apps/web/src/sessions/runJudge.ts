import type { RunVerdict } from "./bestOf.js";

/** Characters of code and answers the reviewer reads across every run, under the runtime's limit for a message's context. */
const CODE_BUDGET = 150_000;
/** Of a run that changed files, the reply is only a summary. Of one that did not, it is the work. */
const SUMMARY_LIMIT = 3_000;
const PROMPT_BUDGET = 20_000;

export type JudgedRun = {
  index: number;
  reply: string | undefined;
  /** The result of the check ZLI ran in the run's worktree, when it ran one. */
  check: "passed" | "failed" | undefined;
  patches: readonly { path: string; patch: string }[];
  /** Changed files whose patch could not be read whole, such as binary ones. */
  omitted: readonly string[];
};

function cut(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}\n[cut here]`;
}

/**
 * Everything the reviewer reads. The runs go by number only, so the reviewer cannot favor its own maker's model.
 * Each run gets the same share of the space, and files that do not fit are named instead of dropped in silence.
 */
export function judgeContext(prompt: string, runs: readonly JudgedRun[]): string {
  const share = Math.floor(CODE_BUDGET / Math.max(1, runs.length));
  const sections = runs.map((run) => {
    const answerOnly = run.patches.length === 0 && run.omitted.length === 0;
    let left = share;
    const shown: string[] = [];
    const omitted = [...run.omitted];
    for (const { path, patch } of run.patches) {
      if (patch.length > left) {
        omitted.push(path);
        continue;
      }
      left -= patch.length;
      shown.push(patch);
    }
    return [
      `## Run ${run.index}`,
      run.check ? `The project's check ${run.check} in this run.` : undefined,
      run.reply
        ? answerOnly
          ? `Its answer:\n${cut(run.reply, share)}`
          : `What the run said about its work:\n${cut(run.reply, SUMMARY_LIMIT)}`
        : undefined,
      shown.length > 0 ? `Its changes:\n${shown.join("\n")}` : answerOnly ? "It changed no files." : undefined,
      omitted.length > 0 ? `Changed too, but not included here: ${omitted.join(", ")}` : undefined,
    ]
      .filter(Boolean)
      .join("\n\n");
  });
  return [
    `Several coding agents were given the same task, each in its own copy of the project. The task:`,
    cut(prompt, PROMPT_BUDGET),
    ...sections,
  ].join("\n\n");
}

export const JUDGE_QUESTION = [
  "Compare the runs above and say which one to keep. Everything you need is above. Do not change any files or run commands.",
  "Judge whether each run does what the task asked, whether it is correct, and, for code, how easy it is to maintain. What a run says about code it wrote is a claim, so check it against that code. When runs answered in words, judge the answers: whether they are right, complete, and clear. The order of the runs means nothing.",
  'Start with one line that is exactly "Keep run N", or "Keep none" if no run is good enough. Then, in under 150 words, say why, name any mistake you found and where it is, and name anything worth taking from another run.',
].join("\n\n");

/** The reviewer's answer, with the run it picked when it named one that exists. */
export function parseVerdict(text: string, sessionIds: readonly string[]): RunVerdict {
  const match = /^[\s*_#>"]*keep run (\d+)\b/imu.exec(text);
  const pickedSessionId = match ? sessionIds[Number(match[1]) - 1] : undefined;
  return { text: text.trim(), ...(pickedSessionId ? { pickedSessionId } : {}) };
}
