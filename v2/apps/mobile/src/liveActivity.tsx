import { Button, HStack, Image, Link, Spacer, Text, VStack } from "@expo/ui/swift-ui";
import {
  buttonStyle,
  controlSize,
  fixedSize,
  font,
  foregroundStyle,
  frame,
  lineLimit,
  padding,
  tint,
  widgetURL,
} from "@expo/ui/swift-ui/modifiers";
import { addUserInteractionListener, createLiveActivity, type LiveActivityEnvironment } from "expo-widgets";

import type { LiveAction, LiveStatus } from "./lib/liveStatus.js";

const NAME = "ZliAgents";
/** iOS suspends the app soon after it leaves the screen, and the activity stops updating with it. */
const STALE_AFTER_MS = 30_000;

type ActivityProps = {
  agent: string;
  detail: string;
  badge: string;
  others: string;
  needsYou: boolean;
  url: string;
  actions: LiveAction[];
};

// Runs in the widget extension from a serialized copy: everything it uses has to be inside it.
const AgentsActivity = (props: ActivityProps, environment: LiveActivityEnvironment) => {
  "widget";
  const dark = environment.colorScheme === "dark";
  const amber = dark ? "#e3b45f" : "#875500";
  const blue = dark ? "#8ab0fe" : "#2350c4";
  const accent = props.needsYou ? amber : blue;
  const islandAccent = props.needsYou ? "#e3b45f" : "#8ab0fe";
  const symbol = props.needsYou ? "exclamationmark.bubble.fill" : "ellipsis.bubble.fill";
  const detail = environment.isStale ? "Open ZLI Remote to see the latest." : props.detail;

  // Once the text gives way to that line, there is nothing left on screen to approve, only the app to open.
  const actions: LiveAction[] = environment.isStale
    ? [
        ...props.actions.filter((action) => action.kind === "reject" || action.kind === "stop"),
        { target: props.url, label: "Open", kind: "open" },
      ]
    : props.actions;

  const details = (color: string, stop: string, actions: LiveAction[]) => {
    const lines = [
      <Text
        key="detail"
        modifiers={[font({ size: 14 }), lineLimit(2), fixedSize({ horizontal: false, vertical: true })]}
      >
        {detail}
      </Text>,
    ];
    if (props.others) {
      lines.push(
        <Text
          key="others"
          modifiers={[
            font({ size: 14 }),
            foregroundStyle({ type: "hierarchical", style: "secondary" }),
            // The rest of a list of working agents, a name per line.
            lineLimit(3),
          ]}
        >
          {props.others}
        </Text>,
      );
    }
    if (actions.length > 0) {
      lines.push(
        <HStack key="actions" spacing={8}>
          {actions.map((action) =>
            action.kind === "open" ? (
              <Link
                key={action.target}
                destination={action.target}
                label={action.label}
                modifiers={[buttonStyle("bordered"), controlSize("small"), tint(color)]}
              />
            ) : (
              <Button
                key={action.target}
                target={action.target}
                label={action.label}
                modifiers={[
                  buttonStyle(action.kind === "approve" ? "borderedProminent" : "bordered"),
                  controlSize("small"),
                  tint(action.kind === "approve" ? color : action.kind === "stop" ? stop : "gray"),
                ]}
              />
            ),
          )}
        </HStack>,
      );
    }
    return lines;
  };

  const banner = (actions: LiveAction[]) => (
    <VStack alignment="leading" spacing={6} modifiers={[padding({ all: 14 }), widgetURL(props.url)]}>
      <HStack spacing={8}>
        <Image systemName={symbol} color={accent} />
        <Text modifiers={[font({ size: 15, weight: "semibold" }), lineLimit(1)]}>{props.agent}</Text>
        <Spacer />
        <Text modifiers={[font({ size: 13, weight: "medium" }), foregroundStyle(accent), lineLimit(1), fixedSize()]}>
          {props.badge}
        </Text>
      </HStack>
      {details(accent, dark ? "#ef7b7b" : "#b3261e", actions)}
    </VStack>
  );

  return {
    banner: banner(actions),
    // Apple Watch and CarPlay cut the text to their own size, so nothing can be approved there.
    bannerSmall: banner(actions.filter((action) => action.kind !== "approve")),
    compactLeading: <Image systemName={symbol} color={islandAccent} />,
    compactTrailing: (
      <Text modifiers={[font({ size: 13, weight: "semibold" }), foregroundStyle(islandAccent), lineLimit(1)]}>
        {props.badge}
      </Text>
    ),
    minimal: <Image systemName={symbol} color={islandAccent} />,
    // Leading and trailing share a row with the center region, so a center title squeezes the badge
    // and the icon into the island's corners. The text goes in the full-width bottom region instead.
    expandedLeading: (
      <Image systemName={symbol} color={islandAccent} size={20} modifiers={[padding({ leading: 6, top: 6 })]} />
    ),
    expandedTrailing: (
      <Text
        modifiers={[
          font({ size: 13, weight: "medium" }),
          foregroundStyle(islandAccent),
          lineLimit(1),
          fixedSize(),
          padding({ trailing: 6, top: 6 }),
        ]}
      >
        {props.badge}
      </Text>
    ),
    expandedBottom: (
      <VStack
        alignment="leading"
        spacing={6}
        modifiers={[
          frame({ maxWidth: Infinity, alignment: "leading" }),
          padding({ horizontal: 6, bottom: 4 }),
          widgetURL(props.url),
        ]}
      >
        <Text modifiers={[font({ size: 15, weight: "semibold" }), lineLimit(1)]}>{props.agent}</Text>
        {details(islandAccent, "#ef7b7b", actions)}
      </VStack>
    ),
  };
};

const factory = createLiveActivity<ActivityProps>(NAME, AgentsActivity);

let activityId: string | undefined;
/** The person swiped the activity away; it stays away until no agent needs it. */
let dismissed = false;

export async function showActivity(status: LiveStatus, options: { background: boolean }): Promise<void> {
  if (dismissed) return;
  const props: ActivityProps = {
    agent: status.agent,
    detail: status.detail,
    badge: status.badge,
    others: status.others ?? "",
    needsYou: status.needsYou,
    url: status.url,
    actions: status.actions,
  };
  const staleDate = options.background ? new Date(Date.now() + STALE_AFTER_MS) : undefined;
  const running = factory.getInstances();
  // After a relaunch the activity from before is still up; adopt it rather than start a second one.
  const mine = activityId === undefined ? running[0] : running.find((instance) => instance.getId() === activityId);
  if (activityId !== undefined && !mine) {
    dismissed = true;
    return;
  }
  for (const extra of running) {
    if (extra.getId() !== mine?.getId()) void extra.end("immediate").catch(() => {});
  }
  if (mine) {
    activityId = mine.getId();
    await mine.update(props, staleDate);
    return;
  }
  // ActivityKit only starts an activity while the app is on screen.
  if (options.background) return;
  activityId = factory.start(props, props.url, staleDate).getId();
}

export async function hideActivity(): Promise<void> {
  activityId = undefined;
  dismissed = false;
  await Promise.all(factory.getInstances().map((instance) => instance.end("immediate")));
}

export function onActivityAction(listener: (target: string) => void): { remove(): void } {
  // The source of a Live Activity's button is the activity's id, not its name, and this is the app's only widget.
  return addUserInteractionListener((event) => listener(event.target));
}
