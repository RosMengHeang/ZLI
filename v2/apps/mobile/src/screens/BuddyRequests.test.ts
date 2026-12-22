import type { RuntimeProjection } from "@zli-v2/contracts";
import { isValidElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

const push = vi.fn();
vi.mock("react-native", () => ({ StyleSheet: { create: (styles: unknown) => styles }, Text: "Text", View: "View" }));
vi.mock("../navigation.js", () => ({ useNavigation: () => ({ push }) }));
vi.mock("../theme.js", () => ({
  radius: {},
  TAP: 44,
  space: {},
  type: {},
  usePalette: () => ({ tones: { amber: {} } }),
}));
vi.mock("../ui/BuddyFace.js", () => ({ BuddyFace: "Face" }));
vi.mock("../ui/components.js", () => ({ Tappable: "Tappable" }));
vi.mock("../ui/Icon.js", () => ({ Icon: "Icon" }));
vi.mock("./RequestCard.js", () => ({ RequestCard: "RequestCard" }));

const { BuddyRequests } = await import("./BuddyRequests.js");

type Props = { children?: ReactNode; request?: { requestId: string }; onPress?: () => void };
/** The names, cards and buttons drawn, in order. There is no phone here, so the elements are read as they are. */
function drawn(node: ReactNode): (string | (() => void))[] {
  if (Array.isArray(node)) return node.flatMap(drawn);
  if (typeof node === "string") return [node];
  if (!isValidElement<Props>(node)) return [];
  const { children, request, onPress } = node.props;
  return [...(request ? [`card ${request.requestId}`] : []), ...drawn(children), ...(onPress ? [onPress] : [])];
}

const at = "2026-12-20T09:00:00.000Z";
const projection = {
  threads: [],
  buddies: ["Pip", "Rex"].map((name) => ({ buddyId: name, name, chatThreadId: `t-${name}` })),
  buddyGroups: [{ groupId: "g" }],
  buddyMessages: [
    { messageId: "a", buddyId: "Pip", role: "you", text: "a", at, team: "t", group: "g" },
    { messageId: "buddy-note:help", buddyId: "Pip", role: "buddy", text: "help", at, team: "t", to: "Rex" },
    { messageId: "help", buddyId: "Rex", role: "you", text: "help", at, from: "Pip" },
  ],
  messages: [
    { messageId: "u1", threadId: "t-Pip", role: "user", text: "a", queueId: "buddy-chat:a" },
    { messageId: "u2", threadId: "t-Rex", role: "user", text: "help", queueId: "buddy-chat:help" },
  ],
  requests: ["Pip", "Rex"].map((name) => ({ requestId: name, threadId: `t-${name}`, kind: "approval", payload: {} })),
} as unknown as RuntimeProjection;

describe("requests in a buddy conversation", () => {
  it("names who asks in a group, and opens the chat of a teammate the group asked for help", () => {
    const shown = drawn(BuddyRequests({ projection, where: { groupId: "g" } }));
    expect(shown.slice(0, -1)).toEqual(["Pip", "card Pip", "Rex", " is waiting for you"]);
    (shown.at(-1) as () => void)();
    expect(push).toHaveBeenCalledWith({ name: "buddy", buddyId: "Rex" });
    expect(drawn(BuddyRequests({ projection, where: { buddyId: "Rex" } }))).toEqual(["card Rex"]);
  });
});
