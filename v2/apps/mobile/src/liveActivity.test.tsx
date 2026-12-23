import { beforeEach, describe, expect, it, vi } from "vitest";

import type { LiveAction } from "./lib/liveStatus.js";

type Layout = Record<string, unknown>;
type Interaction = { source: string; target: string };

const widgets = vi.hoisted(() => ({
  layout: undefined as ((props: unknown, environment: unknown) => Layout) | undefined,
  press: undefined as ((event: Interaction) => void) | undefined,
}));

vi.mock("@expo/ui/swift-ui", () =>
  Object.fromEntries(["Button", "HStack", "Image", "Link", "Spacer", "Text", "VStack"].map((name) => [name, name])),
);
vi.mock("@expo/ui/swift-ui/modifiers", () =>
  Object.fromEntries(
    [
      "buttonStyle",
      "controlSize",
      "fixedSize",
      "font",
      "foregroundStyle",
      "frame",
      "lineLimit",
      "padding",
      "tint",
      "widgetURL",
    ].map((name) => [name, () => name]),
  ),
);
vi.mock("expo-widgets", () => ({
  createLiveActivity: (_name: string, layout: typeof widgets.layout) => {
    widgets.layout = layout;
    return { getInstances: () => [] };
  },
  addUserInteractionListener: (listener: typeof widgets.press) => {
    widgets.press = listener;
    return { remove: () => {} };
  },
}));

const { onActivityAction } = await import("./liveActivity.js");

/** The buttons and links drawn in one part of the activity, by their label. */
function labels(node: unknown): string[] {
  if (Array.isArray(node)) return node.flatMap(labels);
  if (!node || typeof node !== "object") return [];
  const { type, props } = node as { type?: unknown; props?: { label?: string; children?: unknown } };
  return [...((type === "Button" || type === "Link") && props?.label ? [props.label] : []), ...labels(props?.children)];
}

const actions: LiveAction[] = [
  { target: "respond/t1/r1/approve/x", label: "Approve", kind: "approve" },
  { target: "respond/t1/r1/reject", label: "Reject", kind: "reject" },
];
const draw = (environment: Record<string, unknown>) =>
  widgets.layout?.(
    {
      agent: "Codex",
      detail: "x",
      badge: "Needs you",
      others: "",
      needsYou: true,
      url: "zli-remote://agent/t1",
      actions,
    },
    environment,
  ) ?? {};

describe("live activity", () => {
  beforeEach(() => {
    widgets.press = undefined;
  });

  it("hears its buttons, whose source is the activity's id", () => {
    const heard: string[] = [];
    onActivityAction((target) => heard.push(target));
    widgets.press?.({ source: "5C8C0B1E-0000-4000-8000-000000000001", target: "stop/t1" });
    expect(heard).toEqual(["stop/t1"]);
  });

  it("offers Approve on the phone, and not on a watch, which cuts the text", () => {
    const layout = draw({});
    expect(labels(layout.banner)).toEqual(["Approve", "Reject"]);
    expect(labels(layout.expandedBottom)).toEqual(["Approve", "Reject"]);
    expect(labels(layout.bannerSmall)).toEqual(["Reject"]);
  });

  it("offers Open in place of Approve once it is out of date", () => {
    const layout = draw({ isStale: true });
    for (const part of [layout.banner, layout.bannerSmall, layout.expandedBottom])
      expect(labels(part)).toEqual(["Reject", "Open"]);
  });
});
