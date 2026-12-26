/** Whether this page is a machine's page inside this computer's window, and what the two pages tell each other. */

export function machineFrameId(target: Window = window): string | undefined {
  if (target.parent === target) return undefined;
  return new URLSearchParams(target.location.search).get("machine") ?? undefined;
}

export function isMachineFrame(target: Window = window): boolean {
  return machineFrameId(target) !== undefined;
}

const ARRIVAL = "zli:machine-arrival";
const FOCUS = "zli:machine-focus";

/** Tells an open machine page that there is something new to show, so it need not load again. */
export function announceArrival(frame: Window | null | undefined): void {
  frame?.dispatchEvent(new Event(ARRIVAL));
}

export function onArrivalAnnounced(listener: () => void): () => void {
  window.addEventListener(ARRIVAL, listener);
  return () => window.removeEventListener(ARRIVAL, listener);
}

export type FrameFocus = { machineId: string; threadId: string | undefined };

/** From inside a machine's page: which chat it shows, so this computer's sidebar can mark it. */
export function reportFrameFocus(threadId: string | undefined): void {
  const machineId = machineFrameId();
  if (machineId) window.parent.dispatchEvent(new CustomEvent<FrameFocus>(FOCUS, { detail: { machineId, threadId } }));
}

export function onFrameFocus(listener: (focus: FrameFocus) => void): () => void {
  const handle = (event: Event) => listener((event as CustomEvent<FrameFocus>).detail);
  window.addEventListener(FOCUS, handle);
  return () => window.removeEventListener(FOCUS, handle);
}
