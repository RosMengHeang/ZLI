import { RuntimeProjection } from "@zli-v2/contracts";
import { PhoneMachine } from "@zli-v2/remote-protocol";

import { type DemoDesktop, demoProjection } from "./demoDesktop.js";
import { ids } from "./fixtures.js";

/**
 * A demo desktop with a chat in every state, on the desktop itself, another computer and in the cloud, to look at
 * how Chats draws each one. `EXPO_PUBLIC_ZLI_DEMO=states` runs it.
 */

type State = "asks" | "limit" | "working" | "starting" | "resumes" | "done" | "failed" | "stopped" | "new";
type DemoChat = {
  state: State;
  title: string;
  provider: "claude-code" | "codex" | "droid";
  /** What the person asked. */
  asked: string;
  /** The command it asks to run, the step it is on, what went wrong or its last reply. */
  text: string;
  minutes: number;
};

const OWN: DemoChat[] = [
  {
    state: "limit",
    title: "Translate the emails",
    provider: "claude-code",
    asked: "Translate the welcome emails into French.",
    text: "Two of the five emails are translated.",
    minutes: 18,
  },
  {
    state: "starting",
    title: "Speed up the photo grid",
    provider: "codex",
    asked: "Scrolling the photo grid stutters. Find out why.",
    text: "",
    minutes: 0,
  },
  {
    state: "resumes",
    title: "Move the icons to SVG",
    provider: "claude-code",
    asked: "Replace the PNG icons with SVG.",
    text: "Half the icons are done.",
    minutes: 25,
  },
  {
    state: "done",
    title: "Add a sign-out button",
    provider: "claude-code",
    asked: "Add a sign-out button to the account menu.",
    text: "The account menu has a sign-out button now, and its test passes.",
    minutes: 32,
  },
  {
    state: "failed",
    title: "Upgrade the database",
    provider: "codex",
    asked: "Upgrade the database to version 18.",
    text: "The connection was refused",
    minutes: 55,
  },
  {
    state: "stopped",
    title: "Try a new header",
    provider: "droid",
    asked: "Try a shorter header on the home page.",
    text: "The header is 48 points high in this version.",
    minutes: 90,
  },
  { state: "new", title: "New chat", provider: "claude-code", asked: "", text: "", minutes: 0 },
];

type DemoMachine = Pick<PhoneMachine, "id" | "name" | "kind" | "state"> & { demo: DemoChat[] };

const MACHINES: DemoMachine[] = [
  {
    id: "states-laptop",
    name: "Laptop upstairs",
    kind: "computer",
    state: "connected",
    demo: [
      {
        state: "asks",
        title: "Draft the release notes",
        provider: "codex",
        asked: "Draft the release notes for 1.4 and publish them.",
        text: "npm run build",
        minutes: 6,
      },
      {
        state: "working",
        title: "Add the dark theme",
        provider: "claude-code",
        asked: "Add a dark theme and a switch in Settings.",
        text: "Editing src/theme.ts",
        minutes: 3,
      },
      {
        state: "done",
        title: "Tidy the settings page",
        provider: "claude-code",
        asked: "Group the settings by topic.",
        text: "Settings has four groups now.",
        minutes: 41,
      },
    ],
  },
  {
    id: "states-sandbox",
    name: "Load test box",
    kind: "sandbox",
    state: "connected",
    demo: [
      {
        state: "asks",
        title: "Test the checkout",
        provider: "claude-code",
        asked: "Send 200 orders a minute to the test shop.",
        text: "npm run load -- --orders 200",
        minutes: 2,
      },
      {
        state: "working",
        title: "Test the search",
        provider: "codex",
        asked: "Search for 1,000 different words at once.",
        text: "Running 1,000 searches",
        minutes: 1,
      },
      {
        state: "done",
        title: "Test the sign-in",
        provider: "codex",
        asked: "Send 500 sign-ins a minute for ten minutes.",
        text: "500 sign-ins a minute, and none failed.",
        minutes: 38,
      },
      {
        state: "failed",
        title: "Test the uploads",
        provider: "droid",
        asked: "Upload 100 large photos at once.",
        text: "The sandbox ran out of disk space",
        minutes: 70,
      },
    ],
  },
  {
    // Everything here is finished, so it has no heading and its chat is under Done.
    id: "states-finished",
    name: "Docs sandbox",
    kind: "sandbox",
    state: "connected",
    demo: [
      {
        state: "done",
        title: "Check the links in the docs",
        provider: "claude-code",
        asked: "Find dead links in the docs.",
        text: "Three links were dead. All three are fixed.",
        minutes: 48,
      },
    ],
  },
  {
    id: "states-server",
    name: "Build server",
    kind: "server",
    state: "offline",
    demo: [
      {
        state: "working",
        title: "Build the nightly version",
        provider: "codex",
        asked: "Build the nightly version and upload it.",
        text: "Running pnpm build",
        minutes: 130,
      },
    ],
  },
];

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
/** Ids that stay the same, so a chat in the list and the one it opens are the same chat. */
const idOf = (place: number, chat: number, part: number) =>
  `bb${String(part).padStart(6, "0")}-0000-4000-8000-${String(place * 100 + chat).padStart(12, "0")}`;

const STATUS: Record<State, string> = {
  asks: "waiting",
  limit: "idle",
  working: "working",
  starting: "starting",
  resumes: "idle",
  done: "idle",
  failed: "failed",
  stopped: "stopped",
  new: "idle",
};

function chatParts(chats: DemoChat[], place: number, worktreeId: string) {
  const threads = chats.map((chat, index) => ({
    threadId: idOf(place, index, 1),
    worktreeId,
    provider: chat.provider,
    ...(chat.state === "new" ? {} : { chatTitle: chat.title }),
    status: STATUS[chat.state],
    capabilities: { modelSwitch: "in-session", permissionSwitch: "in-session" },
    ...(chat.state === "working" || chat.state === "asks" ? { activeTurnId: idOf(place, index, 2) } : {}),
    ...(chat.state === "failed" ? { errorMessage: chat.text } : {}),
    ...(chat.state === "limit" ? { usageLimit: { resetsAt: ago(-120) } } : {}),
    ...(chat.state === "resumes" ? { usageLimit: { resetsAt: ago(-120), autoResume: true } } : {}),
  }));
  const messages = chats.flatMap((chat, index) => {
    if (!chat.asked) return [];
    const said = { threadId: idOf(place, index, 1), createdAt: ago(chat.minutes) };
    const replied =
      chat.state === "done" || chat.state === "stopped" || chat.state === "limit" || chat.state === "resumes";
    return [
      { ...said, messageId: `states-${place}-${index}-asked`, role: "user", text: chat.asked },
      ...(replied
        ? [{ ...said, messageId: `states-${place}-${index}-reply`, role: "assistant", text: chat.text }]
        : []),
    ];
  });
  const requests = chats.flatMap((chat, index) =>
    chat.state === "asks"
      ? [
          {
            requestId: `states-${place}-${index}`,
            threadId: idOf(place, index, 1),
            kind: "approval",
            payload: { toolName: "Bash", input: { command: chat.text } },
          },
        ]
      : [],
  );
  const activities = chats.flatMap((chat, index) =>
    chat.state === "working"
      ? [
          {
            activityId: `states-${place}-${index}-step`,
            threadId: idOf(place, index, 1),
            turnId: idOf(place, index, 2),
            kind: "tool",
            title: chat.text,
            status: "running",
            startedAt: ago(chat.minutes),
          },
        ]
      : [],
  );
  return { threads, messages, requests, activities };
}

function statesProjection(): RuntimeProjection {
  const base = demoProjection();
  const more = chatParts(OWN, 0, ids.main);
  return RuntimeProjection.parse({
    ...base,
    threads: [...base.threads, ...more.threads],
    messages: [...(base.messages ?? []), ...more.messages],
    requests: [...(base.requests ?? []), ...more.requests],
    activities: [...(base.activities ?? []), ...more.activities],
  });
}

function machineRows(): PhoneMachine[] {
  return MACHINES.map(({ demo, ...machine }, place) =>
    PhoneMachine.parse({
      ...machine,
      chats: demo.map((chat, index) => ({
        threadId: idOf(place + 1, index, 1),
        title: chat.title,
        provider: chat.provider,
        project: "app",
        branch: "main",
        status: STATUS[chat.state],
        needsYou: chat.state === "asks",
        text:
          chat.state === "asks"
            ? `Run a command: ${chat.text}`
            : chat.state === "failed"
              ? `Failed: ${chat.text}`
              : chat.text,
        lastAt: ago(chat.minutes),
      })),
    }),
  );
}

function machineProjection(machineId: string): RuntimeProjection {
  const place = MACHINES.findIndex((machine) => machine.id === machineId);
  const base = demoProjection();
  return RuntimeProjection.parse({
    ...base,
    worktrees: base.worktrees.filter((worktree) => worktree.worktreeId === ids.main),
    ...chatParts(MACHINES[place]?.demo ?? [], place + 1, ids.main),
    terminals: [],
    queuedMessages: [],
    reviews: [],
    usage: [],
    buddies: [],
    tasks: [],
  });
}

export const statesDesktop: DemoDesktop = {
  projection: statesProjection,
  machines: machineRows,
  machine: machineProjection,
};
