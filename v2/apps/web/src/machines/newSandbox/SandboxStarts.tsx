import { CLOUD_PROVIDER_PLANS, type SandboxStart, type SandboxStartStep } from "@zli-v2/contracts";
import { useEffect, useRef, useState } from "react";

import { formatBytes } from "../../mobile/mobile.js";
import { Button, IconButton } from "../../ui/Button.js";
import { CloudLogo } from "../CloudLogo.js";
import { messageOf, type SandboxApi, useSandboxStarts } from "./newSandbox.js";
import "../move/move.css";
import "./newSandbox.css";

const STEPS: Record<SandboxStartStep, string> = {
  create: "Making the sandbox",
  tools: "Checking the agent",
  "sign-in": "Signing in",
  send: "Sending the project",
  setup: "Setting up the project",
  chat: "Starting the chat",
};
const ORDER = Object.keys(STEPS) as SandboxStartStep[];

/** A card for each sandbox on its way, above whatever the person works on meanwhile. */
export function SandboxStarts({
  sandbox,
  place,
}: {
  sandbox: SandboxApi;
  /** What is on screen. A chat opens by itself only while the person is still where they sent it from. */
  place: string;
}) {
  const starts = useSandboxStarts(sandbox);
  const placeNow = useRef(place);
  placeNow.current = place;
  const sentFrom = useRef(new Map<string, string>());
  useEffect(() => {
    for (const { startId, state } of starts) {
      const from = sentFrom.current.get(startId);
      if (state === "running") {
        if (from === undefined) sentFrom.current.set(startId, placeNow.current);
        continue;
      }
      if (state !== "done" || from === undefined) continue;
      sentFrom.current.delete(startId);
      if (from === placeNow.current && !isTyping()) void sandbox.open(startId).catch(() => undefined);
    }
  }, [starts, sandbox]);
  return starts.map((start) => <StartCard key={start.startId} sandbox={sandbox} start={start} />);
}

/** Moving to another chat in the middle of a sentence would send the rest of it there. */
function isTyping(): boolean {
  const focused = document.activeElement;
  return focused instanceof HTMLTextAreaElement && focused.value.trim() !== "";
}

export function StartCard({ sandbox, start }: { sandbox: SandboxApi; start: SandboxStart }) {
  const [problem, setProblem] = useState<string>();
  const [copied, setCopied] = useState(false);
  const { startId, state, step, message, note, machineId, sentBytes, totalBytes } = start;
  const running = state === "running";
  const service = CLOUD_PROVIDER_PLANS[start.provider].displayName;
  const run = (work: () => Promise<unknown>) => {
    setProblem(undefined);
    void work().catch((error: unknown) => setProblem(messageOf(error)));
  };
  const copy = async () => {
    const text = await sandbox.text(startId);
    if (text === undefined) return;
    await navigator.clipboard.writeText(text);
    setCopied(true);
  };
  const sending = step === "send" && totalBytes ? { sent: sentBytes ?? 0, total: totalBytes } : undefined;
  const line = running
    ? `${ORDER.indexOf(step) + 1} of ${ORDER.length}. ${message ?? STEPS[step]}${sending ? `, ${formatBytes(sending.sent)} of ${formatBytes(sending.total)}` : ""}`
    : state === "done"
      ? `The chat is running on ${service}`
      : state === "cancelled"
        ? "Stopped"
        : state === "needs-you"
          ? "Needs you"
          : `${STEPS[step]} did not work on ${service}`;
  return (
    <section className="sandbox-start" aria-label={`Sandbox for ${start.title}`}>
      <div className="sandbox-start-head">
        {running ? <span className="spinner" aria-hidden="true" /> : <CloudLogo provider={start.provider} size={18} />}
        <div className="sandbox-start-copy">
          <span className="sandbox-start-title" title={start.title}>
            {start.title}
          </span>
          <span className="sandbox-start-step" role="status">
            {line}
          </span>
        </div>
        {running ? (
          <Button size="sm" variant="ghost" onClick={() => run(() => sandbox.cancel(startId))}>
            Stop
          </Button>
        ) : (
          <IconButton
            label="Dismiss sandbox notice"
            icon="x"
            size="sm"
            onClick={() => run(() => sandbox.dismiss(startId))}
          />
        )}
      </div>
      {sending ? (
        <progress
          className="move-progress sandbox-start-bar"
          aria-label="Project sent"
          max={sending.total}
          value={sending.sent}
        />
      ) : null}
      {!running && message ? (
        <p
          className={`sandbox-start-message${state === "failed" ? " is-error" : ""}`}
          role={state === "failed" ? "alert" : undefined}
        >
          {message}
        </p>
      ) : null}
      {note ? <p className="sandbox-start-message">{note}</p> : null}
      {problem ? (
        <p className="sandbox-start-message is-error" role="alert">
          {problem}
        </p>
      ) : null}
      {running ? null : (
        <div className="sandbox-start-actions">
          {state === "done" || (state === "needs-you" && machineId) ? (
            <Button size="sm" variant="primary" onClick={() => run(() => sandbox.open(startId))}>
              {state === "done" ? "Open the chat" : "Open sandbox"}
            </Button>
          ) : null}
          {state === "failed" || state === "cancelled" || state === "needs-you" ? (
            <Button size="sm" onClick={() => run(() => sandbox.retry(startId))}>
              {state === "cancelled" ? "Continue" : "Try again"}
            </Button>
          ) : null}
          {start.canSkip ? (
            <Button size="sm" onClick={() => run(() => sandbox.retry(startId, { skipSetup: true }))}>
              Start without setup
            </Button>
          ) : null}
          {state === "failed" && machineId ? (
            <Button size="sm" variant="ghost" onClick={() => run(() => sandbox.open(startId))}>
              Open sandbox
            </Button>
          ) : null}
          {state === "failed" || state === "cancelled" ? (
            <Button size="sm" variant="ghost" onClick={() => run(copy)}>
              {copied ? "Copied" : "Copy message"}
            </Button>
          ) : null}
        </div>
      )}
    </section>
  );
}
