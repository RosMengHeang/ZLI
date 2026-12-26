import type { MachineSummary, MoveArrival } from "@zli-v2/contracts";
import { LOCAL_MACHINE_ID } from "@zli-v2/contracts";
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";

import type { MachineBridge, ZliBridge } from "../../runtime/bridge.js";
import { announceArrival } from "../../runtime/frameMode.js";
import { requestSettings } from "../../settings/openSettings.js";
import { Button } from "../../ui/Button.js";
import { Icon } from "../../ui/Icon.js";
import { EmptyState, LoadingState } from "../../ui/Pane.js";
import { connectMachine } from "../connectMachine.js";
import { machineStatus } from "../machineStatus.js";
import { useMachineView, wasCancelled } from "../useMachineView.js";
import "./frames.css";

type Framed = {
  machineId: string;
  /** False after going back: the page stays loaded, so opening the machine again is instant. */
  visible: boolean;
  /** Bumped each time the person opens it, which connects it again when its link is down. */
  opened: number;
};

/** The machine shown in this window's main area, in place of this computer's chats. */
export function useMachineFrames(
  machine: MachineBridge | undefined,
  /** Runs each time the window goes to a machine, with what to open when that machine is this computer. */
  onShown: (show?: MoveArrival["show"]) => void,
) {
  const [framed, setFramed] = useState<Framed>();
  const frameRef = useRef<HTMLIFrameElement>(null);
  const shown = useRef(onShown);
  shown.current = onShown;
  const back = useCallback(
    () => setFramed((current) => (current?.visible ? { ...current, visible: false } : current)),
    [],
  );
  useEffect(
    () =>
      machine?.frames?.onShow(({ machineId, arrival }) => {
        if (machineId === LOCAL_MACHINE_ID) {
          back();
          shown.current(arrival?.show);
          return;
        }
        shown.current();
        setFramed((current) => ({ machineId, visible: true, opened: (current?.opened ?? 0) + 1 }));
        // A page that is still loading asks for its arrival by itself.
        if (arrival) announceArrival(frameRef.current?.contentWindow);
      }),
    [machine, back],
  );
  const front = framed?.visible ? framed.machineId : undefined;
  useEffect(() => void machine?.frames?.front?.(front).catch(() => undefined), [machine, front]);
  const show = useCallback(
    (machineId: string, arrival?: MoveArrival) => machine?.frames?.show(machineId, arrival),
    [machine],
  );
  return { framed, frameRef, show, back };
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The machine's page filling the main area like a normal chat; the sidebar beside it stays this computer's. */
export function MachineFrameView({
  machine,
  framed,
  frameRef,
  onBack,
}: {
  machine: MachineBridge;
  framed: Framed;
  frameRef: RefObject<HTMLIFrameElement | null>;
  onBack(): void;
}) {
  const { machineId, visible, opened } = framed;
  const view = useMachineView(machine);
  const entry = view?.machines.find((candidate) => candidate.machineId === machineId);
  const connected = entry?.link === "connected";
  const [loaded, setLoaded] = useState(false);
  const [trying, setTrying] = useState(false);
  const [problem, setProblem] = useState<string>();

  const entryRef = useRef(entry);
  entryRef.current = entry;
  const connect = useCallback(async () => {
    const target = entryRef.current;
    if (!target) return;
    setTrying(true);
    setProblem(undefined);
    try {
      await connectMachine(machine, target);
    } catch (error) {
      if (!wasCancelled(messageOf(error))) setProblem(messageOf(error));
    } finally {
      setTrying(false);
    }
  }, [machine]);

  const known = entry !== undefined;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `opened` is the person opening this machine again.
  useEffect(() => {
    const target = entryRef.current;
    if (!known || !target || target.link === "connected" || machineStatus(target).busy) return;
    void connect();
  }, [known, opened, connect]);

  useEffect(() => {
    if (connected) setLoaded(true);
  }, [connected]);

  const label = entry?.label ?? "the machine";
  const status = entry ? machineStatus(entry) : undefined;
  return (
    <section
      className={`machine-frame-view${visible ? "" : " is-away"}`}
      aria-label={entry ? `Chats on ${entry.label}` : "Another machine"}
      inert={!visible}
    >
      {loaded && entry && !connected && !status?.busy ? (
        <div className="machine-frame-banner" role="status">
          <div className="banner banner-warning">
            <Icon name="alert" size={14} />
            <span className="banner-message">
              {entry.label}: {status?.text ?? "Disconnected"}
            </span>
            <Button size="xs" variant="ghost" loading={trying} onClick={() => void connect()}>
              Reconnect
            </Button>
          </div>
        </div>
      ) : null}
      {view && !entry ? (
        <div className="machine-frame-card">
          <EmptyState title="That machine is no longer added" detail="Add it again to open its chats.">
            <Button onClick={onBack}>Back to this computer</Button>
          </EmptyState>
        </div>
      ) : loaded && entry ? (
        <FramedPage key={machineId} machine={machine} entry={entry} frameRef={frameRef} />
      ) : !entry || trying || connected || status?.busy ? (
        <div className="machine-frame-card">
          <LoadingState label={entry?.step ? `${status?.text ?? "Connecting"} on ${label}` : `Opening ${label}`} />
        </div>
      ) : (
        <div className="machine-frame-card">
          <ConnectState
            entry={entry}
            problem={problem}
            onConnect={() => void connect()}
            onBack={onBack}
            machine={machine}
          />
        </div>
      )}
    </section>
  );
}

/** Why the machine is not open yet, and the way on. */
function ConnectState({
  entry,
  problem,
  machine,
  onConnect,
  onBack,
}: {
  entry: MachineSummary;
  problem: string | undefined;
  machine: MachineBridge;
  onConnect(): void;
  onBack(): void;
}) {
  const status = machineStatus(entry);
  const stopped = entry.kind === "ssh" && !entry.cloud && entry.runtime === "stopped";
  const failed = problem !== undefined || entry.problem !== undefined;
  return (
    <EmptyState
      title={stopped ? `ZLI is not running on ${entry.label}` : `Not connected to ${entry.label}`}
      detail={problem ?? status.detail ?? "Its chats and agents show here once it is connected."}
      {...(failed ? { icon: "alert" as const, tone: "danger" as const } : {})}
    >
      {stopped ? (
        <Button variant="primary" onClick={() => void machine.start(entry.machineId).catch(() => undefined)}>
          Start it there
        </Button>
      ) : (
        <Button variant="primary" onClick={onConnect}>
          {failed ? "Try again" : "Connect"}
        </Button>
      )}
      {failed ? <Button onClick={() => requestSettings("machines")}>Machine settings</Button> : null}
      <Button variant="ghost" onClick={onBack}>
        Back to this computer
      </Button>
    </EmptyState>
  );
}

/** The machine's own page. A subframe runs no preload, so its bridge is put on this window before it loads. */
function FramedPage({
  machine,
  entry,
  frameRef,
}: {
  machine: MachineBridge;
  entry: MachineSummary;
  frameRef: RefObject<HTMLIFrameElement | null>;
}) {
  const { machineId } = entry;
  const [ready, setReady] = useState(false);
  const [problem, setProblem] = useState<string>();
  useEffect(() => {
    const { frames } = machine;
    if (!frames) return;
    window.__zliFrames ??= {};
    const bridges: Record<string, ZliBridge | undefined> = window.__zliFrames;
    try {
      bridges[machineId] = frames.bridge(machineId).bridge;
      setReady(true);
    } catch (error) {
      setProblem(messageOf(error));
      return;
    }
    return () => {
      delete bridges[machineId];
      frames.release(machineId);
      setReady(false);
    };
  }, [machine, machineId]);
  if (problem)
    return (
      <div className="machine-frame-card">
        <EmptyState icon="alert" tone="danger" title={`${entry.label} could not be opened`} detail={problem} />
      </div>
    );
  if (!ready)
    return (
      <div className="machine-frame-card">
        <LoadingState label={`Opening ${entry.label}`} />
      </div>
    );
  return (
    <iframe
      ref={frameRef}
      className="machine-frame"
      src={`${window.location.pathname}?machine=${encodeURIComponent(machineId)}`}
      title={`Chats on ${entry.label}`}
    />
  );
}
