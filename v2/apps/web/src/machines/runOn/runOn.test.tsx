// @vitest-environment jsdom

import type {
  FolderCheck,
  FolderProgress,
  FolderSend,
  MachineSummary,
  MoveAgentChoice,
  ProviderDiscovery,
  WorktreeId,
} from "@zli-v2/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ZliBridge } from "../../runtime/bridge.js";
import { RunOnButton } from "./RunOnButton.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const TREE = "00000000-0000-4000-8000-0000000000b1" as WorktreeId;
const NEW_TREE = "00000000-0000-4000-8000-0000000000b2";
const wanted: MoveAgentChoice = { provider: "codex", permissionMode: "supervised" };
const machineOf = (machineId: string, label: string, patch: Partial<MachineSummary> = {}) =>
  ({ machineId, kind: "ssh", label, link: "connected", runtime: "running", ...patch }) as MachineSummary;
const local = machineOf("local", "Desk", { kind: "local" });
const codex = (email: string) =>
  ({
    provider: "codex",
    displayName: "Codex",
    status: "found",
    path: "/bin/codex",
    login: { status: "signed-in", email },
  }) as ProviderDiscovery;
const checkOf = (email: string, patch: Partial<FolderCheck> = {}): FolderCheck => ({
  source: {
    project: { name: "app", rootCommit: "a".repeat(40) },
    platform: "win32",
    branch: "main",
    account: { status: "signed-in", email: "me@example.com" },
    changedFiles: 1,
    ignored: [],
    leftOut: [],
    commits: [],
    windowsUnsafe: [],
    caseClashes: [],
    blockers: [],
  },
  target: { platform: "linux", projects: [], have: {}, folders: true },
  providers: [codex(email)],
  problems: [],
  ...patch,
});

let root: Root;
let host: HTMLElement;
beforeEach(() => {
  localStorage.clear();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  delete window.zli;
});

function setup(machines: MachineSummary[], check: FolderCheck | Error = checkOf("me@example.com")) {
  let progress: ((next: FolderProgress) => void) | undefined;
  const view = { activeMachineId: "local", epoch: 0, machines };
  const move = {
    checkFolder: vi.fn(async () => {
      if (check instanceof Error) throw check;
      return check;
    }),
    sendFolder: vi.fn(
      async (_input: unknown): Promise<{ worktreeId: string } | undefined> => ({ worktreeId: NEW_TREE }),
    ),
    cancelFolder: vi.fn(async () => undefined),
    onFolder: (listener: typeof progress) => {
      progress = listener;
      return () => undefined;
    },
    open: vi.fn(async () => view),
  };
  const machine = {
    current: () => ({ machineId: "local", epoch: 0, kind: "local", label: "Desk", platform: "windows" }),
    view: async () => view,
    onView: () => () => undefined,
    connect: vi.fn(async () => view),
    frames: {},
    move,
  };
  window.zli = { machine } as unknown as ZliBridge;
  return { machine, move, report: (next: FolderProgress) => progress?.(next) };
}
const button = (name: string) =>
  [...document.querySelectorAll<HTMLElement>('button, [role^="menuitem"]')].find((entry) =>
    entry.textContent?.includes(name),
  );
const press = (name: string) =>
  act(async () => {
    const found = button(name);
    if (!found) throw new Error(`No "${name}" in ${document.body.textContent}`);
    found.click();
  });
const show = async (onSent = vi.fn(), folder = async () => TREE) => {
  await act(async () =>
    root.render(
      <RunOnButton
        text={() => "Fix the login"}
        folder={folder}
        agent={wanted}
        providers={[codex("me@example.com")]}
        onSent={onSent}
      />,
    ),
  );
  return onSent;
};

describe("Run on", () => {
  it("opens an existing remote folder directly without sending local files", async () => {
    const REMOTE_PROJECT =
      "00000000-0000-4000-8000-0000000000c1" as FolderCheck["target"]["projects"][number]["projectId"];
    const made = setup(
      [local, machineOf("ssh:box", "Box")],
      checkOf("me@example.com", {
        notice: "Box is reached over SSH as box. Whoever runs that server can read what you send.",
        remoteFolders: [
          {
            projectId: REMOTE_PROJECT,
            worktreeId: NEW_TREE as WorktreeId,
            name: "payments-api",
            path: "/srv/payments-api",
            branch: "main",
          },
        ],
      }),
    );
    const onSent = await show();
    await press("This computer");
    await press("Box");
    expect(document.body.textContent).toContain("Box is reached over SSH as box.");
    await press("Use folder on Box");
    expect(document.body.textContent).toContain("Opens in payments-api (main) at /srv/payments-api.");
    expect(document.body.textContent).toContain("Nothing is sent from this computer.");
    await press("Continue on Box");
    expect(made.move.sendFolder).not.toHaveBeenCalled();
    expect(made.move.open).toHaveBeenCalledWith({
      machineId: "ssh:box",
      show: { draft: { worktreeId: NEW_TREE, text: "Fix the login", agent: wanted } },
    });
    expect(onSent).toHaveBeenCalled();
  });

  it("sends the folder and opens the chat there with what was typed, asking nothing for the same account", async () => {
    const made = setup([local, machineOf("ssh:box", "Box")]);
    const onSent = await show();
    await press("This computer");
    await press("Box");
    expect(document.body.textContent).toContain("Codex goes on with the same account, me@example.com.");
    expect(made.move.sendFolder).not.toHaveBeenCalled();
    await press("Continue on Box");
    expect(made.move.sendFolder).toHaveBeenCalledWith(
      expect.objectContaining({ worktreeId: TREE, from: "local", to: "ssh:box" }),
    );
    expect(made.move.open).toHaveBeenCalledWith({
      machineId: "ssh:box",
      show: { draft: { worktreeId: NEW_TREE, text: "Fix the login", agent: wanted } },
    });
    expect(onSent).toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("names the .env files that stay and those Git sends", async () => {
    const check = checkOf("me@example.com");
    check.source = { ...check.source, leftOut: [".env", "a/.env", "b/.env", "c/.env"], envFiles: [".env.a", ".env.b"] };
    setup([local, machineOf("ssh:box", "Box")], check);
    await show();
    await press("This computer");
    await press("Box");
    expect(document.body.textContent).toContain("Secrets in .env, a/.env, b/.env, 1 more, sign-ins");
    expect(document.body.textContent).toContain("Git tracks .env.a, .env.b, so they go too");
  });

  it("asks for the agent when another account is signed in there", async () => {
    setup([local, machineOf("ssh:box", "Box")], checkOf("work@example.com"));
    await show();
    await press("This computer");
    await press("Box");
    expect(document.body.textContent).toContain("is signed in as work@example.com on Box, not me@example.com");
    expect((button("Continue on Box") as HTMLButtonElement).disabled).toBe(true);
  });

  it("keeps what was typed when the person says no, and when sending fails", async () => {
    const made = setup([local, machineOf("ssh:box", "Box")]);
    const onSent = await show();
    await press("This computer");
    await press("Box");
    made.move.sendFolder.mockResolvedValueOnce(undefined);
    await press("Continue on Box");
    made.move.sendFolder.mockRejectedValueOnce(new Error("Box went away."));
    await press("Continue on Box");
    expect(document.body.textContent).toContain("Box went away.");
    expect(onSent).not.toHaveBeenCalled();
    expect(made.move.open).not.toHaveBeenCalled();
  });

  it("shows how far it is, and cancels", async () => {
    const made = setup([local, machineOf("ssh:box", "Box")]);
    let fail: (error: Error) => void = () => undefined;
    made.move.sendFolder.mockImplementation(() => new Promise((_, reject) => (fail = reject)));
    await show();
    await press("This computer");
    await press("Box");
    await press("Continue on Box");
    const [sent] = made.move.sendFolder.mock.calls.map(([input]) => input as FolderSend);
    if (!sent) throw new Error("nothing sent");
    const { moveId } = sent;
    act(() => made.report({ moveId, step: "sending", sentBytes: 1, totalBytes: 4 }));
    expect(document.querySelector("progress")?.value).toBe(1);
    await press("Cancel sending");
    expect(made.move.cancelFolder).toHaveBeenCalledWith(moveId);
    await act(async () => fail(new Error("Sending was cancelled.")));
    expect(button("Continue on Box")).toBeDefined();
  });

  it("wakes a machine that is away, and says how to add one when there is none", async () => {
    const made = setup([local, machineOf("ssh:box", "Box", { link: "idle" })]);
    await show();
    await press("This computer");
    await press("Box");
    expect(made.machine.connect).toHaveBeenCalledWith("ssh:box");
    expect(made.move.checkFolder).not.toHaveBeenCalled();
    act(() => root.unmount());
    root = createRoot(host);
    setup([local]);
    await show();
    await press("This computer");
    expect(button("Add a sandbox or computer")).toBeDefined();
  });

  it("says why when the folder here cannot be used", async () => {
    const made = setup([local, machineOf("ssh:box", "Box")]);
    await show(vi.fn(), async () => {
      throw new Error("The project could not be opened.");
    });
    await press("This computer");
    await press("Box");
    expect(document.body.textContent).toContain("The project could not be opened.");
    expect(made.move.checkFolder).not.toHaveBeenCalled();
    expect(button("Try again")).toBeDefined();
  });

  it("is not offered from inside another machine's page", async () => {
    const made = setup([local, machineOf("ssh:box", "Box")]);
    made.machine.current = () => ({ machineId: "ssh:box", epoch: 0, kind: "ssh", label: "Box", platform: "posix" });
    await show();
    expect(host.textContent).toBe("");
  });
});
