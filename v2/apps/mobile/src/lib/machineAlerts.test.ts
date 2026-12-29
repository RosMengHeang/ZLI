import type { PhoneMachine, PhoneMachineChat } from "@zli-v2/remote-protocol";
import { describe, expect, it } from "vitest";

import { shouldShowAlert } from "./alerts.js";
import { machineAlerts } from "./machineAlerts.js";

const chat = (patch: Partial<PhoneMachineChat> = {}): PhoneMachineChat => ({
  threadId: "00000000-0000-4000-8000-000000000001" as PhoneMachineChat["threadId"],
  title: "Load test",
  provider: "codex",
  branch: "perf",
  status: "working",
  needsYou: false,
  text: "npm test",
  ...patch,
});
const box = (chats: PhoneMachineChat[], patch: Partial<PhoneMachine> = {}): PhoneMachine => ({
  id: "box",
  name: "Load test box",
  state: "connected",
  chats,
  ...patch,
});
const between = (before: PhoneMachineChat[], after: PhoneMachineChat[]) => machineAlerts([box(before)], [box(after)]);
const idle = { status: "idle", text: "**Done**, all `green`." };

describe("machineAlerts", () => {
  it("says what a chat did and on which machine", () => {
    const told = (patch: Partial<PhoneMachineChat>) =>
      between([chat()], [chat(patch)]).alerts.map(({ kind, state, body }) => [kind, state, body]);
    expect(told(idle)).toEqual([["finished", "Finished", "On Load test box · Done, all green."]]);
    expect(told({ status: "failed", text: "Failed: out of memory" })).toEqual([
      ["failed", "Failed", "On Load test box · out of memory"],
    ]);
    expect(told({ status: "stopped" })).toEqual([["stopped", "Stopped", "On Load test box · perf"]]);
    expect(told({ status: "waiting", needsYou: true, text: "Run a command: ls" })).toEqual([
      ["question", "Needs you", "On Load test box · Run a command: ls"],
    ]);
    expect(told({ text: "npm run build" })).toEqual([]);
  });

  it("alerts once per request, and takes the alert away once it is answered", () => {
    const asks = chat({ status: "waiting", needsYou: true, text: "First" });
    const alert = between([chat()], [asks]).alerts[0];
    expect(between([asks], [{ ...asks, lastAt: "later" }]).alerts).toEqual([]);
    expect(between([asks], [{ ...asks, text: "Second" }]).alerts).toMatchObject([{ key: alert?.key }]);
    expect(between([asks], [chat()])).toEqual({ alerts: [], answered: [alert?.key] });
  });

  it("stays quiet about a list, machine or chats it sees for the first time", () => {
    const asks = chat({ status: "waiting", needsYou: true });
    expect(machineAlerts(undefined, [box([asks])]).alerts).toEqual([]);
    expect(machineAlerts([box([asks])], undefined).alerts).toEqual([]);
    expect(machineAlerts([], [box([asks])]).alerts).toEqual([]);
    expect(machineAlerts([box([], { state: "connecting" })], [box([asks])]).alerts).toEqual([]);
    const other = chat({ threadId: "00000000-0000-4000-8000-000000000002" as PhoneMachineChat["threadId"] });
    expect(between([other], [other, asks]).alerts).toHaveLength(1);
  });

  it("does not show for the chat already open on that machine", () => {
    const [alert] = between([chat()], [chat(idle)]).alerts;
    if (!alert) throw new Error("no alert");
    const context = { active: true, openThreadId: alert.threadId };
    expect(shouldShowAlert(alert, { ...context, openMachineId: "box" })).toBe(false);
    expect(shouldShowAlert(alert, context)).toBe(true);
  });
});
