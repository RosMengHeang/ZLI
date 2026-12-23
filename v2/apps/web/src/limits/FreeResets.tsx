import type { PlanLimitReading } from "@zli-v2/contracts";
import { createContext, useContext, useState } from "react";

import { ConfirmDialog } from "../review/ConfirmDialog.js";
import { openExternalLink } from "../review/links.js";
import { useRuntime } from "../runtime/RuntimeProvider.js";
import { Button, IconButton } from "../ui/Button.js";
import { Icon } from "../ui/Icon.js";
import { detailWindows, formatPercent, formatResetIn, spendFreeReset, windowLabel } from "./limits.js";

import "./freeResets.css";

/** Below this share used, a reset gives back little, so the person is told they may want to keep it. */
const WORTH_RESETTING_PERCENT = 50;
const CLAUDE_USAGE_PAGE = "https://claude.ai/settings/usage";

type Result = { text: string; failed: boolean };

/**
 * The free resets a login has and the way to use one: a ticket and a count, small enough for a list of many logins.
 * Nothing shows for a provider that has none to give, or when the count is unknown, as with an older Codex.
 */
export function FreeResets({
  reading,
  name,
  now,
}: {
  reading: PlanLimitReading | undefined;
  /** Which login a reset is for, as the person knows it. */
  name: string;
  now: number;
}) {
  if (reading?.state !== "ok") return null;
  if (reading.provider === "claude-code") return <ClaudeResets reading={reading} name={name} />;
  if (!reading.freeResets) return null;
  return <CountedResets reading={reading} available={reading.freeResets.available} name={name} now={now} />;
}

function CountedResets({
  reading,
  available,
  name,
  now,
}: {
  reading: PlanLimitReading;
  available: number;
  name: string;
  now: number;
}) {
  const { dispatch } = useRuntime();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result>();
  const expires = available > 0 ? formatResetIn(reading.freeResets?.expiresAt, now) : undefined;
  const spend = async () => {
    setBusy(true);
    try {
      const outcome = await spendFreeReset(dispatch, reading);
      setResult({
        text:
          outcome === "reset"
            ? "Reset used. Your limits start over."
            : outcome === "nothing-to-reset"
              ? "Nothing to reset yet, so none was used."
              : "This login has no free resets left.",
        failed: false,
      });
    } catch (error) {
      setResult({ text: error instanceof Error ? error.message : String(error), failed: true });
    } finally {
      setBusy(false);
      setAsking(false);
    }
  };
  const detail = expires ? `${available === 1 ? "Expires" : "First expires"} in ${expires}` : undefined;
  const count = available === 1 ? "1 reset" : `${available} resets`;
  return (
    <>
      {available > 0 ? (
        <Button
          size="xs"
          icon="ticket"
          aria-label={`${count} for ${name}, use one`}
          tooltip={detail ? `Use a free reset. ${detail}` : "Use a free reset"}
          onClick={() => setAsking(true)}
        >
          {count}
        </Button>
      ) : (
        <span className="free-resets-none" data-tooltip="No free resets">
          <Icon name="ticket" size={13} aria-hidden="true" />
          <span aria-hidden="true">0</span>
          <span className="sr-only">No free resets</span>
        </span>
      )}
      <ResetResult result={result} />
      {asking ? (
        <ConfirmDialog
          label={`Use a reset for ${name}`}
          title={`Reset your ${name} limits now?`}
          detail={<ResetPreview reading={reading} left={Math.max(0, available - 1)} />}
          confirmLabel="Use reset"
          confirmVariant="primary"
          busy={busy}
          onConfirm={() => void spend()}
          onCancel={() => setAsking(false)}
        />
      ) : null}
    </>
  );
}

/** What a reset gives back, limit by limit, so it is not spent on a plan that is still mostly unused. */
function UsedSoFar({ reading }: { reading: PlanLimitReading }) {
  const windows = detailWindows(reading);
  const fullest = Math.max(0, ...windows.map((window) => window.usedPercent));
  return (
    <>
      <span>
        Used so far: {windows.map((window) => `${windowLabel(window)} ${formatPercent(window.usedPercent)}`).join(", ")}
        .
      </span>
      {fullest < WORTH_RESETTING_PERCENT ? (
        <span>Less than half is used, so you may want to keep this reset for later.</span>
      ) : null}
    </>
  );
}

function ResetPreview({ reading, left }: { reading: PlanLimitReading; left: number }) {
  return (
    <span className="free-resets-preview">
      <UsedSoFar reading={reading} />
      <span>{left === 0 ? "This is your last one." : `You will have ${left} left.`} It cannot be undone.</span>
    </span>
  );
}

/**
 * Opens Claude Code, signed in to an account, on its own /limit-reset. Resolves to a message when it could not start.
 * The shell gives it, since it knows the folder a terminal can open in.
 */
export const ClaudeResetContext = createContext<((accountId: string) => Promise<string | undefined>) | undefined>(
  undefined,
);

/**
 * Anthropic tells and gives Claude's free resets only to its own apps, so there is no count here, and one is used in
 * Claude Code itself.
 */
function ClaudeResets({ reading, name }: { reading: PlanLimitReading; name: string }) {
  const { bridge } = useRuntime();
  const openClaude = useContext(ClaudeResetContext);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const start = async () => {
    setBusy(true);
    setProblem(await openClaude?.(reading.accountId));
    setBusy(false);
    setAsking(false);
  };
  return (
    <>
      <IconButton
        size="xs"
        icon="ticket"
        label={`Free resets for ${name}`}
        tooltip="Free resets"
        onClick={() => setAsking(true)}
      />
      <ResetResult result={problem ? { text: problem, failed: true } : undefined} />
      {asking ? (
        <ConfirmDialog
          label={`Free resets for ${name}`}
          title={`Use a free reset for ${name}?`}
          detail={
            <span className="free-resets-preview">
              <UsedSoFar reading={reading} />
              <span>
                ZLI opens Claude Code in a terminal and runs /limit-reset. If this login has a reset, Claude Code may
                use it right away, and it cannot be undone.
              </span>
              <span>
                <Button
                  size="xs"
                  icon="externalLink"
                  onClick={() => void openExternalLink(bridge, CLAUDE_USAGE_PAGE).then(setProblem)}
                >
                  See your resets on claude.ai
                </Button>
              </span>
            </span>
          }
          confirmLabel="Run /limit-reset"
          confirmVariant="primary"
          busy={busy}
          onConfirm={() => void start()}
          onCancel={() => setAsking(false)}
        />
      ) : null}
    </>
  );
}

/** How using a reset went, or why it failed. */
function ResetResult({ result }: { result: Result | undefined }) {
  if (!result) return null;
  return (
    <span
      className={`free-resets-result${result.failed ? " is-failed" : ""}`}
      role={result.failed ? "alert" : "status"}
    >
      {result.text}
    </span>
  );
}
