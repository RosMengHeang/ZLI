import type { RuntimeProjection, ThreadProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { lastReply } from "./agentAlerts.js";

const thread = { threadId: "t" } as ThreadProjection;
const said = (text: string) =>
  lastReply(
    { messages: [{ messageId: "m", threadId: "t", role: "assistant", text }] } as unknown as RuntimeProjection,
    thread,
  );

describe("lastReply", () => {
  it("reads as plain words, without Markdown marks", () => {
    expect(said("## Done\n\n**Fixed** the `login` form in [LoginForm](src/LoginForm.tsx).")).toBe(
      "Done Fixed the login form in LoginForm.",
    );
    expect(said("- [x] First\n- *Second*\n\n> Quoted\n\n```ts\nrun();\n```")).toBe("First Second Quoted run();");
    expect(said("| Name | Size |\n| --- | ---: |\n| a | 1 |")).toBe("| Name | Size | | a | 1 |");
  });

  it("leaves text that only looks like Markdown", () => {
    expect(said("Set MAX_RETRY_COUNT and __init__ to 2 * 3 * 4, not a*b*c.")).toBe(
      "Set MAX_RETRY_COUNT and __init__ to 2 * 3 * 4, not a*b*c.",
    );
  });

  it("says nothing for a reply with no words left", () => {
    expect(said("```\n```")).toBeUndefined();
  });
});
