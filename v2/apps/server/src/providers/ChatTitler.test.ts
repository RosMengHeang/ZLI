import type {
  RpcRequest,
  RuntimeEventEnvelope,
  RuntimeProjection,
  ThreadMessageProjection,
  ThreadProjection,
} from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import type { Engine } from "../orchestration/Engine.js";
import { ChatTitler, type ChatTitlerOptions, cleanTitle } from "./ChatTitler.js";
import type { ProviderEvent } from "./ProviderService.js";
import type { TitleRequest, TitleWriter } from "./titleWriter.js";

const threadId = "00000000-0000-4000-8000-000000000901";

function setup(
  thread: Partial<ThreadProjection> = {},
  write: TitleWriter = async () => '"Fix ACP connection retries."',
  options: ChatTitlerOptions = {},
) {
  const sent: RpcRequest[] = [];
  const asked: TitleRequest[] = [];
  const failures: string[] = [];
  let agentListener: ((event: ProviderEvent) => void) | undefined;
  let listener: ((envelope: RuntimeEventEnvelope) => void) | undefined;
  const messages: ThreadMessageProjection[] = [];
  const engine = {
    projection: async () =>
      ({
        threads: [{ threadId, worktreeId: "w", provider: "codex", status: "working", capabilities: {}, ...thread }],
        messages,
      }) as unknown as RuntimeProjection,
    subscribe: (next: (envelope: RuntimeEventEnvelope) => void) => {
      listener = next;
      return () => undefined;
    },
    dispatchPromise: async (request: RpcRequest) => {
      sent.push(request);
      return { status: "accepted" };
    },
  } as unknown as Engine;
  const titler = new ChatTitler(
    engine,
    async (request) => {
      asked.push(request);
      return write(request);
    },
    {
      agentEvents: (next) => {
        agentListener = next;
        return () => undefined;
      },
      onFailure: ({ attempt, reason }) => failures.push(`${attempt}: ${reason}`),
      ...options,
    },
  );
  const say = async (messageId: string, text: string, role: "user" | "assistant" = "user") => {
    const message = { messageId, threadId, role, text } as ThreadMessageProjection;
    messages.push(message);
    listener?.({ event: { type: "thread.message.appended", message } } as unknown as RuntimeEventEnvelope);
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const emit = async (event: object) => {
    listener?.({ event } as unknown as RuntimeEventEnvelope);
    await settle();
  };
  const idle = (detail: object = { providerTurnId: "turn" }) =>
    emit({ type: "thread.status.changed", threadId, status: "idle", ...detail });
  const agentTitle = async (title: string) => {
    agentListener?.({ type: "session.titled", threadId, title } as ProviderEvent);
    await settle();
  };
  const titles = () => sent.map((request) => (request.command as { title?: string }).title);
  return { titler, sent, asked, failures, say, emit, idle, agentTitle, titles, settle };
}

describe("ChatTitler", () => {
  it("titles a chat once, from its first message only", async () => {
    const { sent, asked, say } = await setup();
    await say("m1", "so now im using zli and found many issue like the acp connected not working well");
    await say("m2", "Here is what I found.", "assistant");
    await say("m3", "also fix the permission picker");
    expect(asked).toEqual([
      {
        message: "so now im using zli and found many issue like the acp connected not working well",
        provider: "codex",
      },
    ]);
    expect(sent.map((request) => request.command)).toEqual([
      { type: "thread.title", threadId, title: "Fix ACP connection retries" },
    ]);
  });

  it("leaves chats that already have a title, carry on another, or were started by an agent", async () => {
    for (const thread of [{ chatTitle: "Kept" }, { continues: "earlier" }, { startedBy: "agent" }]) {
      const { sent, say } = await setup(thread as Partial<ThreadProjection>);
      await say("m1", "hello");
      expect(sent).toEqual([]);
    }
  });

  it("asks on the chat's own agent, model and account", async () => {
    const { asked, say } = setup({
      provider: "droid",
      model: "glm-5.3",
      accountId: "work",
    } as Partial<ThreadProjection>);
    await say("m1", "hello there");
    expect(asked).toEqual([{ message: "hello there", provider: "droid", model: "glm-5.3", accountId: "work" }]);
  });

  it("tries once more after a reply ends, and then gives up", async () => {
    const chat = setup({}, async () => {
      throw new Error("Not signed in");
    });
    await chat.say("m1", "hello");
    await chat.idle({});
    await chat.idle({ providerTurnId: "turn", cutShort: "stopped" });
    expect(chat.asked).toHaveLength(1);
    await chat.idle();
    await chat.idle();
    expect(chat.asked).toHaveLength(2);
    expect(chat.failures).toEqual(["1: Not signed in", "2: Not signed in"]);
    expect(chat.sent).toEqual([]);
  });

  it("uses the second attempt's title, for the agent the chat has by then", async () => {
    const thread: Partial<ThreadProjection> = { provider: "codex" };
    const answers = [new Error("down"), "Fix login"];
    const chat = setup(thread, async () => {
      const answer = answers.shift();
      if (answer instanceof Error) throw answer;
      return answer as string;
    });
    await chat.say("m1", "hello");
    await chat.idle();
    await chat.idle();
    expect(chat.asked).toHaveLength(2);
    expect(chat.titles()).toEqual(["Fix login"]);
  });

  it("does not try again when titles are off or the chat was deleted", async () => {
    const off = setup({}, async () => undefined);
    await off.say("m1", "hello");
    await off.idle();
    expect(off.asked).toHaveLength(1);
    expect(off.failures).toEqual([]);

    const deleted = setup({}, async () => {
      throw new Error("down");
    });
    await deleted.say("m1", "hello");
    await deleted.emit({ type: "session.deleted", sessionId: "s", threadIds: [threadId], terminalIds: [] });
    await deleted.idle();
    expect(deleted.asked).toHaveLength(1);
  });

  it("takes the agent's own title, and the first title wins", async () => {
    let answer: (title: string) => void = () => undefined;
    const chat = setup({}, () => new Promise((resolve) => (answer = resolve)));
    await chat.agentTitle("Too early");
    await chat.say("m1", "please look at the login page on Safari");
    await chat.agentTitle("New session - 2026-01-05T10:00:00Z");
    await chat.agentTitle("please look at the login...");
    expect(chat.sent).toEqual([]);
    await chat.agentTitle("Safari login page");
    answer("Fix login");
    await chat.settle();
    await chat.agentTitle("Another title");
    expect(chat.titles()).toEqual(["Safari login page"]);
  });

  it("leaves the agent's own titles when Settings picks who writes them", async () => {
    const chat = setup({}, () => new Promise(() => undefined), { useAgentTitles: () => false });
    await chat.say("m1", "please look at the login page");
    await chat.agentTitle("Safari login page");
    expect(chat.sent).toEqual([]);
  });

  it("keeps the title to one clean line", () => {
    expect(cleanTitle('Title: "Login page bug".\nMore text')).toBe("Login page bug");
    expect(cleanTitle("  \n")).toBeUndefined();
    expect(cleanTitle("x".repeat(100))?.length).toBe(80);
  });
});
