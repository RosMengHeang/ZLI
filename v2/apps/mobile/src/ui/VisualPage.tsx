import type { ThreadMessageProjection } from "@zli-v2/contracts";
import { useEffect, useState } from "react";
import { ActivityIndicator, StyleSheet, Text, View } from "react-native";

import { useLink } from "../LinkContext.js";
import { type LoadedPage, loadVisualPage } from "../lib/visualPage.js";
import { radius, space, TAP, type, usePalette } from "../theme.js";
import { Tappable } from "./components.js";
import { Icon } from "./Icon.js";
import { PageFrame } from "./PageFrame.js";

type Visual = Extract<NonNullable<ThreadMessageProjection["visual"]>, { kind: "html" }>;

/** What the desktop sends in place of a page, which is read on its own once it shows. */
const LEFT_OUT = "-";

/** A page an agent made to be looked at and used, running in the chat. */
export function VisualPage({ message, visual }: { message: ThreadMessageProjection; visual: Visual }) {
  const link = useLink();
  const palette = usePalette();
  const here = visual.html !== LEFT_OUT;
  const [page, setPage] = useState<LoadedPage>();
  const [attempt, setAttempt] = useState(0);
  const { threadId, messageId } = message;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new attempt reads the page again.
  useEffect(() => {
    if (here) return undefined;
    let live = true;
    void loadVisualPage(link, threadId, messageId).then((loaded) => {
      if (live) setPage(loaded);
    });
    return () => {
      live = false;
    };
  }, [link, threadId, messageId, here, attempt]);
  const html = here ? visual.html : page?.ok ? page.html : undefined;
  if (html !== undefined) return <PageFrame html={html} title={visual.title} mode="shown" />;
  const error = page && !page.ok ? page.error : undefined;
  return (
    <Tappable
      accessibilityRole={error ? "button" : "text"}
      accessibilityLabel={error ? `${visual.title}. ${error} Tap to try again.` : `Loading ${visual.title}`}
      disabled={!error}
      onPress={() => {
        setPage(undefined);
        setAttempt((value) => value + 1);
      }}
      focusRadius={radius.md}
      style={({ pressed }) => [local.box, { backgroundColor: pressed ? palette.overlay : palette.well }]}
    >
      {error ? <Icon name="reload" size={16} color={palette.muted} /> : <ActivityIndicator color={palette.muted} />}
      <View style={local.words}>
        <Text style={[local.title, { color: palette.text }]} numberOfLines={2}>
          {visual.title}
        </Text>
        {error ? <Text style={[local.error, { color: palette.muted }]}>{`${error} Tap to try again.`}</Text> : null}
      </View>
    </Tappable>
  );
}

const local = StyleSheet.create({
  box: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    minHeight: TAP + space.md,
    padding: space.md,
    borderRadius: radius.md,
  },
  words: { flex: 1, gap: 2 },
  title: { ...type.footnote, fontWeight: "600" },
  error: { ...type.caption },
});
