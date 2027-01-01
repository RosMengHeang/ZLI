import type { NearbyComputer } from "@zli-v2/contracts";
import { useCallback, useEffect, useRef, useState } from "react";

import { Button } from "../../ui/Button.js";
import { Dialog } from "../../ui/Dialog.js";
import type { AskApi } from "./nearby.js";
import "../setup/setup.css";
import "./nearby.css";

/** Splits the digits so they are easy to read out and compare. */
export function PairCode({ code }: { code: string }) {
  return (
    <output className="pair-code" aria-label={`Code ${[...code].join(" ")}`}>
      <span>{code.slice(0, 3)}</span>
      <span>{code.slice(3)}</span>
    </output>
  );
}

/** Asks a computer on this network to let this one in, and has the person compare the code on both screens. */
export function AskComputerDialog({
  peer,
  computer,
  onConnected,
  onClose,
}: {
  peer: AskApi;
  computer: NearbyComputer;
  onConnected(machineId: string): void;
  onClose(): void;
}) {
  const [code, setCode] = useState<string>();
  const [same, setSame] = useState(false);
  const [problem, setProblem] = useState<string>();
  const { key, name } = computer;
  const connected = useRef(onConnected);
  connected.current = onConnected;
  const over = useRef(false);

  const ask = useCallback(() => {
    setCode(undefined);
    setSame(false);
    setProblem(undefined);
    over.current = false;
    peer.ask(key).then(
      ({ machineId }) => {
        over.current = true;
        connected.current(machineId);
      },
      (error: unknown) => {
        over.current = true;
        setProblem(error instanceof Error ? error.message : String(error));
      },
    );
  }, [peer, key]);
  useEffect(
    () =>
      peer.onJoinState((event) => {
        if (event.state === "code" && event.code) setCode(event.code);
      }),
    [peer],
  );
  const asked = useRef(false);
  useEffect(() => {
    if (asked.current) return;
    asked.current = true;
    ask();
  }, [ask]);

  const close = () => {
    if (!over.current) void peer.answerCode(false).catch(() => undefined);
    onClose();
  };
  return (
    <Dialog
      label={`Connect to ${name}`}
      title={`Connect to ${name}`}
      subtitle="You do this once. After that, the two computers connect by themselves."
      stacked
      onClose={close}
    >
      <div className="dialog-body pair-body">
        {problem ? (
          <p className="setup-problem" role="alert">
            {problem}
          </p>
        ) : code ? (
          <>
            <PairCode code={code} />
            <ol className="pair-steps">
              <li>On {name}, open the notice from this computer. It must show this same code.</li>
              <li>Choose there what this computer may use, and allow it.</li>
              <li>Come back and say the codes match.</li>
            </ol>
            <p className="machine-note" role="status">
              {same ? `Waiting for ${name} to allow it` : "If the codes differ, someone may be in between. Stop here."}
            </p>
          </>
        ) : (
          <p className="loading-line" role="status">
            <span className="spinner" aria-hidden="true" />
            Asking {name}
          </p>
        )}
      </div>
      <div className="dialog-footer">
        <Button variant="ghost" onClick={close}>
          {problem ? "Close" : code && !same ? "They differ" : "Cancel"}
        </Button>
        {problem ? (
          <Button variant="primary" onClick={ask}>
            Ask again
          </Button>
        ) : (
          <Button
            variant="primary"
            disabled={!code}
            loading={same}
            onClick={() => {
              setSame(true);
              void peer.answerCode(true).catch(() => undefined);
            }}
          >
            The codes match
          </Button>
        )}
      </div>
    </Dialog>
  );
}
