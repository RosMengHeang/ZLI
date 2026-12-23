// @vitest-environment jsdom

import { EnvironmentId, ProjectId, type RuntimeProjection } from "@zli-v2/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

import type { ZliBridge } from "./bridge.js";
import { RuntimeProvider, useRuntimeSelector, useShellProjection } from "./RuntimeProvider.js";
import {
  createRuntimeStore,
  createSelection,
  entriesForThread,
  sameShellProjection,
  shallowArrayEqual,
  shareUnchanged,
} from "./runtimeStore.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const projectId = ProjectId.parse("00000000-0000-4000-8000-000000000010");
const threadId = "00000000-0000-4000-8000-000000000401";

function projection(lastSequence: number, overrides: Partial<RuntimeProjection> = {}): RuntimeProjection {
  return {
    environment: {
      environmentId: EnvironmentId.parse("00000000-0000-4000-8000-000000000001"),
      label: "Local",
      protocolVersion: 1,
      capabilities: {},
    },
    projects: [{ projectId, path: "C:/repo", name: "repo" }],
    worktrees: [],
    threads: [],
    terminals: [],
    browserTabs: [],
    attention: [],
    lastSequence,
    ...overrides,
  };
}

function message(text: string, role: "user" | "assistant" = "user") {
  return { messageId: `m-${text}`, threadId, role, text } as unknown as NonNullable<
    RuntimeProjection["messages"]
  >[number];
}

function fakeBridge() {
  let emit: (next: RuntimeProjection) => void = () => undefined;
  let resolveInitial: (value: RuntimeProjection | undefined) => void = () => undefined;
  const bridge = {
    runtime: {
      getProjection: () =>
        new Promise<RuntimeProjection | undefined>((resolve) => {
          resolveInitial = resolve;
        }),
      onProjection: (listener: (next: RuntimeProjection) => void) => {
        emit = listener;
        return () => {
          emit = () => undefined;
        };
      },
      dispatch: async () => undefined,
    },
  } as unknown as ZliBridge;
  return {
    bridge,
    emit: (next: RuntimeProjection) => emit(next),
    resolveInitial: (next?: RuntimeProjection) => resolveInitial(next),
  };
}

describe("createRuntimeStore", () => {
  it("keeps a pushed projection when the slower initial fetch returns an older one", async () => {
    const fake = fakeBridge();
    const store = createRuntimeStore(fake.bridge);
    store.start();
    const pushed = projection(5);
    fake.emit(pushed);
    fake.resolveInitial(projection(3));
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getSnapshot()).toBe(pushed);
  });

  it("applies the initial fetch when it is newer than anything pushed", async () => {
    const fake = fakeBridge();
    const store = createRuntimeStore(fake.bridge);
    store.start();
    fake.emit(projection(2));
    fake.resolveInitial(projection(4));
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getSnapshot()?.lastSequence).toBe(4);
  });

  it("stops publishing after the subscription ends", async () => {
    const fake = fakeBridge();
    const store = createRuntimeStore(fake.bridge);
    const stop = store.start();
    let calls = 0;
    store.subscribe(() => {
      calls += 1;
    });
    fake.emit(projection(1));
    stop();
    fake.resolveInitial(projection(9));
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toBe(1);
    expect(store.getSnapshot()?.lastSequence).toBe(1);
  });
});

describe("createRuntimeStore folding events", () => {
  function foldingBridge(initial: RuntimeProjection) {
    let send: (change: unknown) => void = () => undefined;
    let fetches = 0;
    const bridge = {
      runtime: {
        getProjection: async () => {
          fetches += 1;
          return initial;
        },
        onProjection: () => () => undefined,
        onProjectionChange: (listener: (change: unknown) => void) => {
          send = listener;
          return () => {
            send = () => undefined;
          };
        },
        dispatch: async () => undefined,
      },
    } as unknown as ZliBridge;
    return { bridge, send: (change: unknown) => send(change), fetches: () => fetches };
  }

  function appended(sequence: number, text: string) {
    return {
      protocolVersion: 1,
      sequence,
      eventId: `00000000-0000-4000-8000-00000000090${sequence}`,
      occurredAt: "2026-12-09T10:00:00.000Z",
      event: { type: "thread.message.appended", message: message(text) },
    };
  }

  it("folds forwarded events into its own copy and keeps untouched parts", async () => {
    const fake = foldingBridge(projection(1, { messages: [message("Hi")] }));
    const store = createRuntimeStore(fake.bridge);
    store.start();
    await vi.waitFor(() => expect(store.getSnapshot()?.lastSequence).toBe(1));
    const before = store.getSnapshot();
    fake.send({ kind: "event", envelope: appended(2, "Next") });
    await vi.waitFor(() => expect(store.getSnapshot()?.lastSequence).toBe(2));
    const after = store.getSnapshot();
    expect(after?.messages?.map((entry) => entry.text)).toEqual(["Hi", "Next"]);
    expect(after?.projects).toBe(before?.projects);
  });

  it("goes on in a hidden window, which draws no frames, while something follows it", async () => {
    const frames = vi.spyOn(globalThis, "requestAnimationFrame").mockReturnValue(1);
    try {
      const fake = foldingBridge(projection(1));
      const store = createRuntimeStore(fake.bridge);
      const stop = store.start();
      await vi.waitFor(() => expect(frames).toHaveBeenCalled());
      expect(store.getSnapshot()).toBeUndefined();
      const release = store.followHidden();
      expect(store.getSnapshot()?.lastSequence).toBe(1);
      fake.send({ kind: "event", envelope: appended(2, "Followed") });
      await vi.waitFor(() => expect(store.getSnapshot()?.lastSequence).toBe(2));
      release();
      stop();
    } finally {
      frames.mockRestore();
    }
  });

  it("catches up when an event overtakes the initial fetch", async () => {
    const fake = foldingBridge(projection(1));
    const fetch = vi
      .spyOn(fake.bridge.runtime, "getProjection")
      .mockResolvedValueOnce(projection(1))
      .mockResolvedValue(projection(2, { messages: [message("Later")] }));
    const store = createRuntimeStore(fake.bridge);
    const stop = store.start();
    fake.send({ kind: "event", envelope: appended(2, "Later") });
    await vi.waitFor(() => expect(store.getSnapshot()?.lastSequence).toBe(2));
    expect(fetch).toHaveBeenCalledTimes(2);
    stop();
  });

  it("fetches the whole projection again when an event was missed", async () => {
    const fake = foldingBridge(projection(1));
    const store = createRuntimeStore(fake.bridge);
    store.start();
    await vi.waitFor(() => expect(store.getSnapshot()?.lastSequence).toBe(1));
    fake.send({ kind: "event", envelope: appended(5, "Later") });
    await vi.waitFor(() => expect(fake.fetches()).toBe(2));
  });
});

describe("createSelection", () => {
  it("returns the previous value while the comparison says nothing changed", () => {
    let current = projection(1, { terminals: [] });
    const select = createSelection<readonly unknown[]>(() => current, shallowArrayEqual);
    const selectTerminals = (value: RuntimeProjection | undefined) => value?.terminals ?? [];
    const first = select(selectTerminals);
    current = projection(2, { terminals: [] });
    expect(select(selectTerminals)).toBe(first);
  });
});

describe("entriesForThread", () => {
  it("returns one thread's entries and the same array for repeated reads", () => {
    const other = { ...message("Elsewhere"), threadId: "other" };
    const entries = [message("One"), other, message("Two")];
    const mine = entriesForThread(entries, threadId);
    expect(mine.map((entry) => entry.text)).toEqual(["One", "Two"]);
    expect(entriesForThread(entries, threadId)).toBe(mine);
    expect(entriesForThread(entries, "missing")).toEqual([]);
  });
});

describe("entriesForThread after a streamed update", () => {
  it("re-indexes only the thread that changed and keeps the other threads' arrays", () => {
    const other = { ...message("Elsewhere"), threadId: "other" };
    const first = [message("One"), other, message("Two")];
    const otherBefore = entriesForThread(first, "other");
    entriesForThread(first, threadId);
    const grown = { ...message("Two"), text: "Two and more" };
    const next = [first[0], other, grown] as typeof first;
    expect(entriesForThread(next, "other")).toBe(otherBefore);
    expect(entriesForThread(next, threadId).map((entry) => entry.text)).toEqual(["One", "Two and more"]);
  });

  it("indexes a thread that appears for the first time and drops one whose entries are gone", () => {
    const other = { ...message("Elsewhere"), threadId: "other" };
    const first = [other, message("One")];
    entriesForThread(first, threadId);
    const added = { ...message("New"), threadId: "added" };
    const next = [message("One"), added] as typeof first;
    expect(entriesForThread(next, "added").map((entry) => entry.text)).toEqual(["New"]);
    expect(entriesForThread(next, "other")).toEqual([]);
    expect(entriesForThread(next, threadId).map((entry) => entry.text)).toEqual(["One"]);
  });
});

describe("entriesForThread while many agents stream", () => {
  it("finds the same entries as reading the whole list, and keeps untouched threads' arrays", () => {
    const ids = ["t0", "t1", "t2", "t3", "t4", "t5", "t6", "t7", "quiet"];
    const entry = (id: string, text: string) => ({ ...message(text), threadId: id });
    let entries = ids.flatMap((id) => [entry(id, "One"), entry(id, "Two")]);
    const quiet = entriesForThread(entries, "quiet");
    for (let round = 0; round < 30; round += 1) {
      // Eight replies grow at once, some gain a message, and now and then the oldest of one is dropped.
      entries = entries.map((item) =>
        item.threadId !== "quiet" && item.text.startsWith("Two") ? { ...item, text: `${item.text}.` } : item,
      );
      if (round % 3 === 0) entries = [...entries, entry(ids[round % 8] as string, `New ${round}`)];
      if (round % 7 === 6) {
        const oldest = entries.findIndex((item) => item.threadId === ids[round % 8]);
        entries = entries.filter((_, index) => index !== oldest);
      }
      for (const id of ids) expect(entriesForThread(entries, id)).toEqual(entries.filter((e) => e.threadId === id));
      if (round < 6) expect(entriesForThread(entries, "quiet")).toBe(quiet);
    }
  });
});

describe("sameShellProjection", () => {
  it("ignores new chat messages that do not change an agent's first prompt", () => {
    const before = projection(1, { messages: [message("Fix the build")] });
    const after = shareUnchanged(
      before,
      projection(2, { messages: [message("Fix the build"), message("Done", "assistant")] }),
    );
    expect(sameShellProjection(before, after)).toBe(true);
  });

  it("notices a thread's first prompt arriving", () => {
    const before = projection(1);
    expect(sameShellProjection(before, shareUnchanged(before, projection(2, { messages: [message("Hi")] })))).toBe(
      false,
    );
  });

  it("ignores a thread's updated time moving within the same minute", () => {
    const thread = { threadId, status: "working", updatedAt: "2026-12-09T10:15:01.000Z" } as never;
    const before = projection(1, { threads: [thread] });
    const sameMinute = projection(2, {
      threads: [{ ...(thread as object), updatedAt: "2026-12-09T10:15:42.000Z" } as never],
    });
    const nextMinute = projection(3, {
      threads: [{ ...(thread as object), updatedAt: "2026-12-09T10:16:00.000Z" } as never],
    });
    const statusChanged = projection(4, {
      threads: [{ ...(thread as object), status: "idle", updatedAt: "2026-12-09T10:15:42.000Z" } as never],
    });
    expect(sameShellProjection(before, shareUnchanged(before, sameMinute))).toBe(true);
    expect(sameShellProjection(before, shareUnchanged(before, nextMinute))).toBe(false);
    expect(sameShellProjection(before, shareUnchanged(before, statusChanged))).toBe(false);
  });

  it("notices changes outside chat state", () => {
    const before = projection(1);
    const after = shareUnchanged(before, projection(2, { attention: [{ threadId } as never] }));
    expect(sameShellProjection(before, after)).toBe(false);
  });
});

describe("shareUnchanged", () => {
  it("drops removed keys and rows without replacing the surviving history", () => {
    const first = { text: "one" };
    const before: { pending?: boolean; rows: { text: string }[] } = { pending: true, rows: [first, { text: "two" }] };
    const after = shareUnchanged(before, { rows: [{ text: "one" }] });
    expect(after).toEqual({ rows: [first] });
    expect(after.rows[0]).toBe(first);
    expect(before.rows).toHaveLength(2);
  });

  it("reuses unchanged parts of a fresh copy and replaces the parts that changed", () => {
    const before = projection(1, { messages: [message("One")] });
    const after = shareUnchanged(before, projection(2, { messages: [message("One"), message("Two")] }));
    expect(after).not.toBe(before);
    expect(after.environment).toBe(before.environment);
    expect(after.projects).toBe(before.projects);
    expect(after.messages).not.toBe(before.messages);
    expect(after.messages?.[0]).toBe(before.messages?.[0]);
    expect(after.messages?.[1]?.text).toBe("Two");
  });

  it("returns the previous projection when a copy is equal to it", () => {
    const before = projection(1, { messages: [message("One")] });
    expect(shareUnchanged(before, projection(1, { messages: [message("One")] }))).toBe(before);
  });
});

describe("useRuntimeSelector", () => {
  it("re-renders a component only when its slice changes", async () => {
    const fake = fakeBridge();
    let shellRenders = 0;
    let messageRenders = 0;
    const selectMessages = (value: RuntimeProjection | undefined) => value?.messages;
    function Shell() {
      useShellProjection();
      shellRenders += 1;
      return null;
    }
    function Messages() {
      useRuntimeSelector(selectMessages);
      messageRenders += 1;
      return null;
    }
    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <RuntimeProvider bridge={fake.bridge}>
          <Shell />
          <Messages />
        </RuntimeProvider>,
      );
    });
    await act(async () => fake.emit(projection(1, { messages: [message("Fix the build")] })));
    const shellAfterFirst = shellRenders;
    const messagesAfterFirst = messageRenders;
    await act(async () =>
      fake.emit(projection(2, { messages: [message("Fix the build"), message("Working", "assistant")] })),
    );
    expect(shellRenders).toBe(shellAfterFirst);
    expect(messageRenders).toBe(messagesAfterFirst + 1);
    await act(async () => root.unmount());
  });
});
