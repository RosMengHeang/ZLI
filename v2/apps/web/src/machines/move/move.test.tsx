// @vitest-environment jsdom

import type {
  MachineSummary,
  MoveAgentChoice,
  MoveCheck,
  MoveProgress,
  ProviderDiscovery,
  ThreadProjection,
} from "@zli-v2/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { MachineBridge } from "../../runtime/bridge.js";
import { MoveDialog } from "./MoveDialog.js";
import { MoveNotice } from "./MoveNotice.js";
import { type MoveApi, type MoveRequest, onMoveRequest } from "./moves.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const CHAT = "00000000-0000-4000-8000-0000000000a1" as ThreadProjection["threadId"];
const MOVE = "00000000-0000-4000-8000-0000000000c1";
const machineOf = (machineId: string, label: string, patch: Partial<MachineSummary> = {}) =>
  ({ machineId, kind: "ssh", label, link: "connected", runtime: "running", ...patch }) as MachineSummary;
const agentOf = (provider: string, patch: object = {}) =>
  ({
    provider,
    displayName: provider === "codex" ? "Codex" : "Claude Code",
    status: "found",
    path: `/bin/${provider}`,
    login: { status: "signed-in" },
    ...patch,
  }) as ProviderDiscovery;
const wanted: MoveAgentChoice = { provider: "claude-code", model: "opus", permissionMode: "supervised" };
const models = [{ id: "opus", label: "Opus" }];
const ACCOUNT = "00000000-0000-4000-8000-0000000000d1";
const mine = { status: "signed-in", email: "me@example.com" };

function checkOf(providers: ProviderDiscovery[], patch: Partial<MoveCheck> = {}): MoveCheck {
  return {
    source: {
      project: { name: "app", rootCommit: "a".repeat(40) },
      platform: "win32",
      branch: "main",
      agent: wanted,
      account: { status: "signed-in", email: "me@example.com" },
      changedFiles: 7,
      messages: 42,
      attachments: 0,
      queued: 0,
      memory: true,
      ignored: [{ path: ".env", bytes: 20 }],
      leftOut: [],
      commits: [],
      windowsUnsafe: [],
      caseClashes: [],
      blockers: [],
    },
    target: { platform: "linux", projects: [], have: {} },
    providers,
    problems: [],
    ...patch,
  };
}

let root: Root;
let host: HTMLElement;
beforeEach(() => {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
});

const local = machineOf("local", "Desk", { kind: "local" });
function bridge(machines: MachineSummary[], check?: MoveCheck | Error, moves: MoveProgress[] = []) {
  const view = { activeMachineId: "local", epoch: 0, machines };
  const move = {
    list: vi.fn(async () => moves),
    onChange: () => () => undefined,
    check: vi.fn(async () => {
      if (check instanceof Error) throw check;
      return check;
    }),
    start: vi.fn(async () => ({})),
    cancel: vi.fn(async () => undefined),
    dismiss: vi.fn(async () => undefined),
    retry: vi.fn(async () => undefined),
    find: vi.fn(async () => CHAT),
    open: vi.fn(async () => view),
    arrival: vi.fn(async () => undefined),
    arrived: vi.fn(async () => undefined),
  };
  const machine = {
    current: () => ({ machineId: "local", epoch: 0, kind: "local", label: "Desk", platform: "windows" }),
    view: async () => view,
    onView: () => () => undefined,
    connect: vi.fn(async () => view),
    move,
  } as unknown as MachineBridge;
  return { machine, move };
}

const request = { threadId: CHAT, from: "local", title: "Fix login" } as MoveRequest;
async function dialog(made: ReturnType<typeof bridge>, onClose = vi.fn()) {
  await act(async () =>
    root.render(
      <MoveDialog
        machine={made.machine}
        move={made.move as unknown as MoveApi}
        request={request}
        providers={[agentOf("claude-code")]}
        onClose={onClose}
      />,
    ),
  );
  return onClose;
}
const button = (name: string) =>
  [...document.querySelectorAll("button")].find((entry) => entry.textContent?.trim() === name);
const press = (name: string) => act(async () => button(name)?.click());

describe("MoveDialog", () => {
  it("is ready in one press, with inline ownership notice and no agent question, when the same account is there", async () => {
    const made = bridge(
      [local, machineOf("ssh:box", "Box")],
      checkOf([agentOf("claude-code", { models, login: mine })], {
        notice: "Box is reached over SSH as box. Whoever runs that server can read what you send.",
      }),
    );
    const onClose = await dialog(made);
    expect(document.body.textContent).toContain("goes on with the same account, me@example.com.");
    expect(document.body.textContent).toContain("Box is reached over SSH as box.");
    expect(document.querySelector(".move-agent")).toBeNull();
    expect(document.body.textContent).toContain("7 changed files and 42 messages");
    await press("Move chat");
    expect(made.move.start).toHaveBeenCalledWith({
      threadId: CHAT,
      from: "local",
      to: "ssh:box",
      files: [],
      agent: wanted,
      memory: true,
    });
    expect(onClose).toHaveBeenCalled();
  });

  it.each([
    ["not installed", [agentOf("codex")], "Claude Code is not installed on Box.", "Install on Box"],
    [
      "signed out",
      [agentOf("codex"), agentOf("claude-code", { login: { status: "signed-out" } })],
      "Claude Code is not signed in on Box.",
      "Sign in on Box",
    ],
  ])("offers the fix and picks no other agent when it is %s", async (_name, providers, text, fix) => {
    const made = bridge([local, machineOf("ssh:box", "Box")], checkOf(providers));
    await dialog(made);
    expect(document.body.textContent).toContain(text);
    expect(button("Move chat")?.disabled).toBe(true);
    await press(fix);
    expect(made.move.open).toHaveBeenCalledWith({ machineId: "ssh:box", show: { settings: "machines" } });
  });

  it("holds the move when the model is not there, and when no agent is ready", async () => {
    const other = [{ id: "haiku", label: "Haiku" }];
    await dialog(bridge([local, machineOf("ssh:box", "Box")], checkOf([agentOf("claude-code", { models: other })])));
    expect(document.body.textContent).toContain("does not offer opus");
    expect(button("Move chat")?.disabled).toBe(true);
    act(() => root.unmount());
    root = createRoot(host);
    await dialog(bridge([local, machineOf("ssh:box", "Box")], checkOf([])));
    expect(document.body.textContent).toContain("No agent on Box is ready");
    expect(button("Move chat")?.disabled).toBe(true);
  });

  it.each([
    [
      "another account",
      { status: "signed-in", email: "work@example.com" },
      "is signed in as work@example.com on Box, not me@example.com",
    ],
    [
      "an account it does not name",
      { status: "signed-in" },
      "cannot tell whether Claude Code on Box uses the same account",
    ],
  ])("asks for the agent when Box has %s", async (_name, login, text) => {
    const made = bridge([local, machineOf("ssh:box", "Box")], checkOf([agentOf("claude-code", { models, login })]));
    await dialog(made);
    expect(document.body.textContent).toContain(text);
    expect(button("Move chat")?.disabled).toBe(true);
    await act(async () => document.querySelector<HTMLButtonElement>(".move-agent button")?.click());
    await act(async () =>
      [...document.querySelectorAll<HTMLElement>('[role="option"]')]
        .find((option) => option.textContent?.includes("Claude Code"))
        ?.click(),
    );
    await press("Move chat");
    expect(made.move.start).toHaveBeenCalledWith(expect.objectContaining({ agent: wanted }));
  });

  it("finds the same account among several saved there", async () => {
    const check = checkOf([
      agentOf("claude-code", { models, login: { status: "signed-in", email: "work@example.com" } }),
    ]);
    const accounts = [{ accountId: ACCOUNT, label: "Mine", email: "me@example.com", active: false }];
    const made = bridge([local, machineOf("ssh:box", "Box")], {
      ...check,
      target: { ...check.target, accounts },
    } as unknown as MoveCheck);
    await dialog(made);
    await press("Move chat");
    expect(made.move.start).toHaveBeenCalledWith(expect.objectContaining({ agent: { ...wanted, accountId: ACCOUNT } }));
  });

  it("sends an ignored file only when it is ticked", async () => {
    const made = bridge(
      [local, machineOf("ssh:box", "Box")],
      checkOf([agentOf("claude-code", { models, login: mine })]),
    );
    await dialog(made);
    const box = document.querySelector<HTMLInputElement>('.move-ignored input[type="checkbox"]');
    expect(box?.checked).toBe(false);
    act(() => box?.click());
    await press("Move chat");
    expect(made.move.start).toHaveBeenCalledWith(expect.objectContaining({ files: [".env"] }));
  });

  it("names .env files that stay, until one is ticked, and those Git sends", async () => {
    const check = checkOf([agentOf("claude-code", { models, login: mine })]);
    check.source = { ...check.source, leftOut: [".env", "big.bin"], envFiles: ["app/.env.shared"] };
    await dialog(bridge([local, machineOf("ssh:box", "Box")], check));
    expect(document.body.textContent).toContain("Secrets in .env, 1 new item (too big");
    expect(document.body.textContent).toContain("Git tracks app/.env.shared, so it goes too");
    await act(async () => document.querySelector<HTMLInputElement>(".move-ignored input")?.click());
    expect(document.body.textContent).not.toContain("Secrets in .env");
  });

  it("stops at a problem with its reason, and at a failed check with a way to repeat it", async () => {
    await dialog(
      bridge([local, machineOf("ssh:box", "Box")], checkOf([], { problems: ["This chat is in a huddle."] })),
    );
    expect(document.body.textContent).toContain("in a huddle");
    expect(button("Move chat")?.disabled).toBe(true);
    act(() => root.unmount());
    root = createRoot(host);
    const made = bridge([local, machineOf("ssh:box", "Box")], new Error("Box did not answer."));
    await dialog(made);
    await press("Check again");
    expect(made.move.check).toHaveBeenCalledTimes(2);
  });

  it("asks which machine when there are several, and cannot pick one that shares only projects", async () => {
    const partial = machineOf("peer:a", "Sam", {
      kind: "peer",
      peer: { grant: { mode: "projects", projectIds: ["p"], permission: "read" } } as never,
    });
    const made = bridge([local, machineOf("ssh:box", "Box"), machineOf("ssh:two", "Two"), partial], checkOf([]));
    await dialog(made);
    expect(made.move.check).not.toHaveBeenCalled();
    const radios = [...document.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    expect(radios.map((entry) => entry.disabled)).toEqual([false, false, true]);
  });

  it("says whether the agent keeps its memory, and leaves it here when asked", async () => {
    const made = bridge(
      [local, machineOf("ssh:box", "Box")],
      checkOf([agentOf("claude-code", { models, login: mine }), agentOf("codex")]),
    );
    await dialog(made);
    expect(document.body.textContent).toContain("Claude Code goes on from where it stopped.");
    act(() => document.querySelector<HTMLInputElement>(".move-memory input")?.click());
    expect(document.body.textContent).toContain("Claude Code starts a new session and reads this chat.");
    await press("Move chat");
    expect(made.move.start).toHaveBeenCalledWith(expect.objectContaining({ memory: false }));
  });

  it("wakes the machine the person stops on", async () => {
    vi.useFakeTimers();
    try {
      const asleep = machineOf("ssh:two", "Two", { link: "idle" });
      const made = bridge([local, machineOf("ssh:box", "Box", { link: "idle" }), asleep]);
      await dialog(made);
      const [, first, second] = [undefined, ...document.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
      act(() => first?.click());
      act(() => second?.click());
      await act(async () => vi.advanceTimersByTime(1_000));
      expect(made.machine.connect).toHaveBeenCalledTimes(1);
      expect(made.machine.connect).toHaveBeenCalledWith("ssh:two");
    } finally {
      vi.useRealTimers();
    }
  });

  it("connects a machine that is away, and says how to add one when there is none", async () => {
    const made = bridge([local, machineOf("ssh:box", "Box", { link: "idle" })]);
    await dialog(made);
    await press("Connect");
    expect(made.machine.connect).toHaveBeenCalledWith("ssh:box");
    act(() => root.unmount());
    root = createRoot(host);
    await dialog(bridge([local]));
    expect(button("Add a machine")).toBeDefined();
  });
});

describe("MoveNotice", () => {
  const thread = (move?: ThreadProjection["move"]) => ({ threadId: CHAT, move }) as ThreadProjection;
  const show = async (
    made: ReturnType<typeof bridge>,
    shown: ThreadProjection,
    onKeepHere = vi.fn(async () => true),
  ) => {
    await act(async () =>
      root.render(<MoveNotice machine={made.machine} thread={shown} title="Fix login" onKeepHere={onKeepHere} />),
    );
    return onKeepHere;
  };
  const progress = (patch: Partial<MoveProgress>) =>
    ({
      moveId: MOVE,
      threadId: CHAT,
      from: "local",
      to: "ssh:box",
      toLabel: "Box",
      step: "waiting",
      ...patch,
    }) as MoveProgress;
  const move = (state: "locked" | "departed") =>
    ({ moveId: MOVE, state, machineId: "ssh:box", machineLabel: "Box" }) as ThreadProjection["move"];

  it("shows nothing for a chat that is not moving", async () => {
    await show(bridge([local]), thread());
    expect(host.textContent).toBe("");
  });

  it("shows what was sent, and cancels", async () => {
    const made = bridge([local], undefined, [
      progress({ step: "sending", sentBytes: 1_048_576, totalBytes: 2_097_152 }),
    ]);
    await show(made, thread(move("locked")));
    expect(host.querySelector("progress")?.value).toBe(1_048_576);
    await press("Cancel move");
    expect(made.move.cancel).toHaveBeenCalledWith(MOVE);
  });

  it("offers no cancel during the handover, and a retry when it waits", async () => {
    await show(bridge([local], undefined, [progress({ step: "handing-over" })]), thread(move("locked")));
    expect(host.querySelector("button")).toBeNull();
    act(() => root.unmount());
    root = createRoot(host);
    const made = bridge([local], undefined, [progress({ step: "handing-over", message: "Waiting for Box." })]);
    await show(made, thread(move("departed")));
    await press("Try again");
    expect(made.move.retry).toHaveBeenCalled();
  });

  it("opens a chat that has gone, or asks to bring it back", async () => {
    const made = bridge([local]);
    await show(made, thread(move("departed")));
    await press("Open");
    expect(made.move.open).toHaveBeenCalledWith({ machineId: "ssh:box", show: { threadId: CHAT } });
    const asked = vi.fn();
    const off = onMoveRequest(asked);
    await press("Bring back");
    off();
    expect(asked).toHaveBeenCalledWith({
      threadId: CHAT,
      from: "ssh:box",
      to: "local",
      title: "Fix login",
      returnsTo: CHAT,
    });
  });

  it("says why when the other machine no longer has the chat", async () => {
    const made = bridge([local]);
    made.move.find.mockRejectedValue(new Error("Box does not have this chat."));
    await show(made, thread(move("departed")));
    await press("Open");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Box does not have this chat.");
  });

  it("frees a chat whose move another ZLI left behind", async () => {
    const onKeepHere = await show(bridge([local]), thread(move("locked")));
    await press("Keep it here");
    expect(onKeepHere).toHaveBeenCalledWith(MOVE);
  });
});
