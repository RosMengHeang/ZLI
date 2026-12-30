import { describe, expect, it } from "vitest";

import {
  type BuddyTalk,
  buddyAnswerQueueId,
  buddyNoteId,
  buddyQueueId,
  buddyTurns,
  conversationRequests,
  fenceTeammateText,
  helpersWaiting,
  unansweredMessages,
  waitingMessages,
  withBuddyOrigin,
} from "./buddyConversations.js";

const minute = (value: number) => new Date(Date.parse("2026-12-20T09:00:00.000Z") + value * 60_000).toISOString();

/** Pip is in both groups; Rex is in the first one only. Each has one hidden chat thread. */
const pip = { buddyId: "pip", chatThreadId: "t-pip" };

type Said = { id: string; at: number; text?: string; buddyId?: string; group?: string; team?: string; from?: string };
const you = ({ id, at, text = id, buddyId = "pip", ...rest }: Said) => ({
  messageId: id,
  buddyId,
  role: "you",
  text,
  at: minute(at),
  ...rest,
});
const inGroup = (group: string, id: string, at: number, text = id) => you({ id, at, text, group, team: `team-${id}` });
const answer = (id: string, at: number, extra: object = {}) => ({
  messageId: `answer-${id}`,
  buddyId: "pip",
  role: "buddy",
  text: "Done",
  at: minute(at),
  ...extra,
});
const ask = (at: number, text: string, extra: object = {}) => ({
  messageId: `log-${at}`,
  threadId: "t-pip",
  role: "user",
  text,
  createdAt: minute(at),
  ...extra,
});
const request = (requestId: string, payload: object = {}, threadId = "t-pip") => ({
  requestId,
  threadId,
  kind: "approval",
  payload,
});

function talk(parts: Record<string, unknown>): BuddyTalk {
  return {
    buddies: [pip, { buddyId: "rex", chatThreadId: "t-rex" }],
    buddyGroups: [{ groupId: "g1" }, { groupId: "g2" }],
    ...parts,
  } as unknown as BuddyTalk;
}
const shownIn = (state: BuddyTalk, where: { buddyId: string } | { groupId: string }) =>
  conversationRequests(state, where).map((entry) => entry.request.requestId);
const everywhere = (state: BuddyTalk) => ({
  pip: shownIn(state, { buddyId: "pip" }),
  g1: shownIn(state, { groupId: "g1" }),
  g2: shownIn(state, { groupId: "g2" }),
});

describe("where a buddy's request belongs", () => {
  it("keeps a private request out of the buddy's groups", () => {
    const state = talk({
      buddyMessages: [inGroup("g1", "a", 1), answer("a", 2, { team: "team-a" }), you({ id: "b", at: 3 })],
      messages: [ask(1, "a"), ask(3, "b")],
      requests: [request("r1")],
    });
    expect(everywhere(state)).toEqual({ pip: ["r1"], g1: [], g2: [] });
  });

  it("keeps a group's request out of the private chat and out of another group with the same buddy", () => {
    const state = talk({
      buddyMessages: [you({ id: "a", at: 1 }), answer("a", 2), inGroup("g2", "b", 3)],
      messages: [ask(1, "a"), ask(3, "b")],
      requests: [request("r1")],
    });
    expect(everywhere(state)).toEqual({ pip: [], g1: [], g2: ["r1"] });
  });

  it("goes by the message the chat is on when a private one and a group one wait together", () => {
    const waiting = {
      buddyMessages: [you({ id: "a", at: 1, text: "ok" }), inGroup("g1", "b", 2, "ok")],
      messages: [ask(1, "ok")],
      requests: [request("r1")],
    };
    // The group's message is queued, or was sent a moment ago and is not queued yet.
    for (const queuedMessages of [[{ queueId: buddyQueueId("b"), threadId: "t-pip" }], []])
      expect(everywhere(talk({ ...waiting, queuedMessages }))).toEqual({ pip: ["r1"], g1: [], g2: [] });
    const next = talk({ ...waiting, messages: [ask(1, "ok"), ask(4, "ok")] });
    expect(everywhere(next)).toEqual({ pip: [], g1: ["r1"], g2: [] });
  });

  it("goes by the id a message was queued under, however alike the words are", () => {
    // The group's "go on" was stopped before the chat got to it; the words alone would point at it.
    const state = talk({
      buddyMessages: [
        you({ id: "a", at: 1, text: "go on" }),
        inGroup("g1", "b", 2, "go on"),
        answer("b", 3, { team: "team-b" }),
      ],
      messages: [ask(4, "go on", { queueId: buddyQueueId("a") })],
      requests: [request("r1")],
    });
    expect(everywhere(state)).toEqual({ pip: ["r1"], g1: [], g2: [] });
    expect(waitingMessages(state, pip).map((message) => message.messageId)).toEqual(["a"]);
  });

  it("keeps on a card which message led to it, for the card and for the answer to it", () => {
    const before = talk({
      buddyMessages: [inGroup("g1", "a", 1), answer("a", 3, { team: "team-a" }), you({ id: "b", at: 10 })],
      messages: [ask(1, "a")],
    });
    // The agent sent nothing about the question it asked.
    const card = withBuddyOrigin(before, request("zli-ask-1", { questions: [{ question: "Which?" }] }) as never);
    const later = { ...before, messages: [ask(1, "a"), ask(10, "b")], requests: [card] } as unknown as BuddyTalk;
    expect(everywhere(later)).toEqual({ pip: [], g1: ["zli-ask-1"], g2: [] });
    const answered = ask(12, "Which?\nAurora", { queueId: buddyAnswerQueueId("a", "answer-1") });
    const turns = buddyTurns({ ...later, messages: [...(later.messages ?? []), answered] } as BuddyTalk, pip);
    expect(turns.at(-1)).toMatchObject({ message: { messageId: "a" }, followUp: true });
  });

  it("tells a group which teammate it asked for help now waits for the person", () => {
    const rex = { buddyId: "rex", chatThreadId: "t-rex" };
    const state = talk({
      buddies: [pip, rex],
      buddyMessages: [
        inGroup("g1", "a", 1),
        you({ id: "help", at: 2, buddyId: "rex", from: "pip" }),
        answer("note", 2, { messageId: buddyNoteId("help"), to: "rex", team: "team-a" }),
      ],
      messages: [ask(3, "help", { threadId: "t-rex", queueId: buddyQueueId("help") })],
      requests: [request("r1", {}, "t-rex")],
    });
    // The card itself stays in Rex's own chat, where its question is.
    expect([shownIn(state, { buddyId: "rex" }), shownIn(state, { groupId: "g1" })]).toEqual([["r1"], []]);
    const helping = (groupId: string) => helpersWaiting(state, groupId).map((buddy) => buddy.buddyId);
    expect([helping("g1"), helping("g2")]).toEqual([["rex"], []]);
  });

  it("falls back to the buddy's own chat when the origin cannot be told", () => {
    const state = talk({
      buddyMessages: [inGroup("g1", "a", 1), inGroup("g2", "b", 2)],
      messages: [ask(1, "a"), ask(2, "b"), ask(3, "Words from nowhere")],
      requests: [request("r1"), request("apps-old", {}), request("zli-ask-1", { questions: [{ question: "Which?" }] })],
    });
    expect(everywhere(state)).toEqual({ pip: ["r1", "apps-old", "zli-ask-1"], g1: [], g2: [] });
    // A group that was deleted cannot show it any more either.
    const gone = talk({
      buddyGroups: [],
      buddyMessages: [inGroup("g1", "a", 1)],
      messages: [ask(1, "a")],
      requests: [request("r1")],
    });
    expect(shownIn(gone, { buddyId: "pip" })).toEqual(["r1"]);
  });

  it("leaves a card that outlives its turn where it was made, after the chat moved on", () => {
    const state = talk({
      buddyMessages: [inGroup("g1", "a", 1), you({ id: "b", at: 10 })],
      messages: [ask(1, "a"), ask(10, "b")],
      activities: [
        { threadId: "t-pip", startedAt: minute(2), input: [{ key: "question", value: "Which name?" }] },
        { threadId: "t-pip", startedAt: minute(11), input: [{ key: "question", value: "Which day?" }] },
      ],
      requests: [
        request("apps-1", { expiresAt: minute(3 + 24 * 60) }),
        request("zli-ask-1", { questions: [{ question: "Which name?" }] }),
        request("zli-ask-2", { questions: [{ question: "Which day?" }] }),
      ],
    });
    expect(everywhere(state)).toEqual({ pip: ["zli-ask-2"], g1: ["apps-1", "zli-ask-1"], g2: [] });
  });

  it("goes on with the message that led to a question once the person answers it", () => {
    const state = talk({
      buddyMessages: [
        inGroup("g1", "a", 1),
        answer("a", 3, { team: "team-a" }),
        you({ id: "b", at: 10 }),
        answer("b", 11),
      ],
      messages: [ask(1, "a"), ask(10, "b"), ask(12, "Which name?\nAurora")],
      activities: [{ threadId: "t-pip", startedAt: minute(2), input: [{ key: "question", value: "Which name?" }] }],
      requests: [request("r1")],
    });
    expect(everywhere(state)).toEqual({ pip: [], g1: ["r1"], g2: [] });
    expect(waitingMessages(state, pip).map((message) => message.messageId)).toEqual(["a"]);
  });
});

describe("what a buddy still has to answer", () => {
  it("does not take a report on the person's chats for an answer", () => {
    const report = { items: [{ itemId: "i", threadId: "t1", kind: "finished", text: "finished." }] };
    const state = talk({ buddyMessages: [you({ id: "a", at: 1 }), answer("report", 2, { report })] });
    expect(unansweredMessages(state, pip).map((message) => message.messageId)).toEqual(["a"]);
  });

  it("ends the wait only in the conversation an answer is for", () => {
    const state = talk({
      buddyMessages: [you({ id: "a", at: 1 }), inGroup("g1", "b", 2), answer("b", 5, { team: "team-b" })],
    });
    expect(unansweredMessages(state, pip).map((message) => message.messageId)).toEqual(["a"]);
  });

  it("does not wait on a message the chat has moved past", () => {
    const state = talk({
      buddyMessages: [you({ id: "a", at: 1 }), inGroup("g1", "b", 2), you({ id: "c", at: 9 })],
      messages: [ask(1, "a"), ask(3, "b")],
    });
    const waiting = waitingMessages(state, pip, { now: Date.parse(minute(10)) });
    expect(waiting.map((message) => message.messageId)).toEqual(["b", "c"]);
  });

  it("leaves alone what was never sent before an update, but not what waits its turn", () => {
    const buddyMessages = [you({ id: "a", at: 1 }), inGroup("g1", "b", 2)];
    const waiting = (after: number, extra: Partial<BuddyTalk> = {}) =>
      waitingMessages({ ...talk({ buddyMessages }), ...extra }, pip, { now: Date.parse(minute(after)) }).length;
    expect([waiting(20), waiting(40)]).toEqual([2, 0]);
    const queuedMessages = [{ queueId: buddyQueueId("b"), threadId: "t-pip" }] as BuddyTalk["queuedMessages"];
    expect(waiting(40, { queuedMessages })).toBe(1);
  });

  it("never takes the person's words for a teammate's", () => {
    const state = talk({
      buddyMessages: [you({ id: "a", at: 1, text: "ok", from: "rex" }), you({ id: "b", at: 2, text: "ok" })],
      messages: [ask(3, `Rex asks:\n${fenceTeammateText("ok")}\nAnswer them.`), ask(4, "ok")],
    });
    expect(buddyTurns(state, pip).map((turn) => turn.message?.messageId)).toEqual(["a", "b"]);
  });
});
