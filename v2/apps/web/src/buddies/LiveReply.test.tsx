// @vitest-environment jsdom

import type { BuddyProjection, RuntimeProjection } from "@zli-v2/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import type { ZliBridge } from "../runtime/bridge.js";
import { RuntimeProvider } from "../runtime/RuntimeProvider.js";
import { BuddyChat } from "./BuddyChat.js";
import { LiveReply, liveReader, wordsSoFar } from "./LiveReply.js";

const liveReply: ReturnType<typeof liveReader> = (...asked) => liveReader()(...asked);

const start = Date.now() - 60_000;
const at = (second: number) => new Date(start + second * 1_000).toISOString();

const builder = {
  buddyId: "b1",
  name: "Builder",
  color: "jade",
  role: "buddy",
  order: 0,
  engine: { mode: "auto" },
  permissionMode: "full-access",
  maxActiveJobs: 2,
  handoffs: [],
  memory: [],
  pendingMemory: [],
  chatThreadId: "t1",
  createdAt: at(0),
  updatedAt: at(0),
} as unknown as BuddyProjection;

type Said = NonNullable<RuntimeProjection["buddyMessages"]>[number];
const you: Said = { messageId: "m1", buddyId: "b1", role: "you", text: "What broke?", at: at(1) };
const ask = { messageId: "u1", threadId: "t1", role: "user", text: "What broke?", createdAt: at(2) };
const words = (text: string) => ({ messageId: "a1", threadId: "t1", role: "assistant", text, turnId: "turn1" });
const step = (textOffset: number) => ({
  activityId: `s${textOffset}`,
  threadId: "t1",
  turnId: "turn1",
  kind: "file-read",
  title: "Read",
  files: ["src/cart.ts"],
  status: "running",
  startedAt: at(3),
  textOffset,
});

function chat(messages: unknown[], extra: Record<string, unknown> = {}): RuntimeProjection {
  return {
    projects: [],
    worktrees: [],
    threads: [],
    terminals: [],
    browserTabs: [],
    attention: [],
    lastSequence: 1,
    buddies: [builder],
    buddyMessages: [you],
    messages,
    ...extra,
  } as unknown as RuntimeProjection;
}

it("looks a turn up again only when a turn or a buddy's message changed", () => {
  const read = liveReader();
  // Counts each look at what the buddies said, which is what finding the turn's message takes.
  let looks = 0;
  const said = new Proxy([you], {
    get: (target, key) => {
      if (key === "filter") looks += 1;
      return Reflect.get(target, key);
    },
  });
  const state = (messages: unknown[]) => chat(messages, { buddyMessages: said });
  expect(read(state([ask, words("One")]), builder).text).toBe("One");
  const first = looks;
  expect(first).toBeGreaterThan(0);
  expect(read(state([ask, words("One two")]), builder).text).toBe("One two");
  expect(looks).toBe(first);
  expect(read(state([ask, words("One two"), { ...ask, messageId: "u2", text: "And now?" }]), builder).text).toBe("");
  expect(looks).toBeGreaterThan(first);
});

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
});

/** A finished job. The chat asks for its card each time the chat itself is drawn, which the tests count. */
const job = {
  taskId: "k1",
  buddyId: "b1",
  projectId: "p1",
  kind: "job",
  goal: "Fix it",
  status: "ready",
  origin: { kind: "chat" },
  revisions: [],
  questions: [],
  reviews: [],
  picks: [],
  createdAt: at(0),
  updatedAt: at(0),
};

/** Shows the buddy's chat over a runtime. `stream` reaches only what reads the runtime itself, as a new word does. */
async function show(first: RuntimeProjection) {
  let push: (next: RuntimeProjection) => void = () => undefined;
  const bridge = {
    app: {},
    runtime: {
      getProjection: async () => first,
      onProjection: (listener: (next: RuntimeProjection) => void) => {
        push = listener;
        return () => undefined;
      },
    },
  } as unknown as ZliBridge;
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  let draws = 0;
  const draw = (projection: RuntimeProjection) =>
    act(async () => {
      push(projection);
      root?.render(
        <RuntimeProvider bridge={bridge}>
          <BuddyChat
            buddy={builder}
            projection={projection}
            run={async () => true}
            onOpenThread={() => undefined}
            renderReply={() => {
              draws += 1;
              return null;
            }}
          />
        </RuntimeProvider>,
      );
    });
  await draw(first);
  return { draw, stream: (next: RuntimeProjection) => act(async () => push(next)), draws: () => draws };
}

const bubbles = () => [...document.querySelectorAll(".buddy-chat-say")].map((entry) => entry.textContent);

describe("wordsSoFar", () => {
  it("never shows any part of a marker, wherever the reply is cut off", () => {
    const reply =
      'On it.\n\n[[job project="shop" buddy="Ada"]]\nFix the cart.\n[[/job]]\nAlso noted.\n[[remember everyone]]Likes tea.[[/remember]]\n[[focus]]Docs.[[/focus]]\nSee [the docs](https://zli.dev) and list[0].';
    for (let end = 1; end <= reply.length; end += 1) {
      const shown = wordsSoFar(reply.slice(0, end));
      expect(shown).not.toMatch(/\[\[|\]\]|\[$|project=|Fix the cart|Likes tea|Docs\./u);
    }
    expect(wordsSoFar(reply)).toBe("On it.\n\nAlso noted.\n\nSee [the docs](https://zli.dev) and list[0].");
  });

  it("leaves double brackets that are not a marker alone", () => {
    expect(wordsSoFar("Use [[ -f x ]] in bash, or [[Page]] in a wiki")).toBe(
      "Use [[ -f x ]] in bash, or [[Page]] in a wiki",
    );
  });
});

describe("liveReply", () => {
  it("shows words only in the conversation they answer", () => {
    const group = { groupId: "g1", name: "Launch", memberIds: ["b1"], leadId: "b1" };
    const inGroup: Said = { ...you, team: "team1", group: "g1" };
    const state = chat([ask, words("The cart.")], { buddyMessages: [inGroup], buddyGroups: [group] });
    expect(liveReply(state, builder, "g1").text).toBe("The cart.");
    expect(liveReply(state, builder, "g2").text).toBe("");
    expect(liveReply(state, builder).text).toBe("");
    // An answer to a teammate is not shown as one to the person.
    const teammate = chat([ask, words("The cart.")], { buddyMessages: [{ ...you, from: "b2" }] });
    expect(liveReply(teammate, builder).text).toBe("");
  });

  it("does not show the last answer again while the next message waits its turn", () => {
    const answered: Said = { messageId: "r1", buddyId: "b1", role: "buddy", text: "The cart.", at: at(4) };
    const next: Said = { ...you, messageId: "m2", text: "And now?", at: at(5) };
    const state = chat([ask, words("The cart.")], { buddyMessages: [you, answered, next] });
    expect(liveReply(state, builder)).toEqual({ text: "", step: "" });
  });

  it("leaves out a line already sent along the way, and says what step it is on", () => {
    const text = "Looking now.";
    const state = chat([ask, words(text)], { activities: [step(text.length)] });
    expect(liveReply(state, builder)).toEqual({ text, step: "Reading cart.ts" });
    const said: Said = { messageId: "p1", buddyId: "b1", role: "buddy", text, at: at(4), progress: true };
    const more = chat([ask, words(`${text}It is the total.`)], {
      activities: [step(text.length)],
      buddyMessages: [you, said],
    });
    expect(liveReply(more, builder)).toEqual({ text: "It is the total.", step: "" });
  });
});

describe("LiveReply", () => {
  it("says who is answering at once, streams without drawing the chat, and gives way to the one answer", async () => {
    const { draw, stream, draws } = await show(chat([], { tasks: [job] }));
    expect(document.querySelector('[role="status"]')?.textContent).toBe("Builder is answering");
    expect(bubbles()).toEqual([]);

    const before = draws();
    expect(before).toBeGreaterThan(0);
    await stream(chat([ask, words("The cart")]));
    expect(bubbles()).toEqual(["The cart"]);
    await stream(chat([ask, words("The cart total.\n[[remem")]));
    expect(bubbles()).toEqual(["The cart total."]);
    expect(draws()).toBe(before);
    // Screen readers are not read each chunk; the finished answer lands in the log, which they do hear.
    expect(document.querySelector(".buddy-chat-say")?.getAttribute("aria-live")).toBe("off");

    const answer: Said = { messageId: "r1", buddyId: "b1", role: "buddy", text: "The cart total.", at: at(9) };
    const reply = words("The cart total.\n[[remember]]Cart.[[/remember]]");
    await draw(chat([ask, reply], { buddyMessages: [you, answer] }));
    expect(document.querySelectorAll(".buddy-chat-say")).toHaveLength(1);
    expect(document.querySelector(".buddy-chat-say")?.closest("[aria-live='off']")).toBeNull();
    expect(document.querySelector(".live-reply")).toBeNull();
  });

  it("follows the words down, and leaves the person where they scrolled to", async () => {
    const { stream } = await show(chat([ask]));
    const log = document.querySelector<HTMLElement>('[role="log"]') as HTMLElement;
    const box = { height: 1_000, top: 700 };
    Object.defineProperty(log, "scrollHeight", { configurable: true, get: () => box.height });
    Object.defineProperty(log, "clientHeight", { configurable: true, get: () => 300 });
    Object.defineProperty(log, "scrollTop", {
      configurable: true,
      get: () => box.top,
      set: (value: number) => {
        box.top = Math.min(value, box.height - 300);
      },
    });
    box.height = 1_200;
    await stream(chat([ask, words("One.")]));
    expect(box.top).toBe(900);
    box.top = 400;
    await act(async () => log.dispatchEvent(new Event("scroll")));
    box.height = 1_500;
    await stream(chat([ask, words("One. Two.")]));
    expect(box.top).toBe(400);
  });

  it("keeps a group member's face and name on its words", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const state = chat([ask, words("The cart.")], {
      buddyMessages: [{ ...you, team: "team1", group: "g1" }],
      buddyGroups: [{ groupId: "g1", name: "Launch", memberIds: ["b1"], leadId: "b1" }],
    });
    await act(async () =>
      root?.render(
        <RuntimeProvider bridge={undefined}>
          <LiveReply buddy={builder} projection={state} groupId="g1" />
        </RuntimeProvider>,
      ),
    );
    expect(document.querySelector(".team-chat-name")?.textContent).toBe("Builder");
    expect(document.querySelector(".team-chat-text")?.textContent).toBe("The cart.");
  });
});
