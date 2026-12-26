import {
  BUDDY_COLORS,
  BUDDY_LOOKS,
  type BuddyColor,
  type BuddyLook,
  BuddyName,
  type BuddyQuality,
  DEFAULT_BUDDY_ACCESS,
  FULL_ACCESS_WARNING,
  type PermissionMode,
} from "@zli-v2/contracts";
import { useState } from "react";
import { KeyboardAvoidingView, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useLink, useQuietSnapshot } from "../LinkContext.js";
import { BUDDY_HEX } from "../lib/buddies.js";
import { BUDDY_ACCESS, freeColor, freeLook, QUALITY_LEVELS } from "../lib/buddyTeam.js";
import { sendCommand } from "../lib/launch.js";
import { useNavigation } from "../navigation.js";
import { newId } from "../platform.js";
import { radius, space, TAP, type, usePalette } from "../theme.js";
import { Button, Field, Header, Notice, Segmented, Tappable } from "../ui/components.js";
import { Icon } from "../ui/Icon.js";
import { PixelBuddy } from "../ui/PixelBuddy.js";

/**
 * Making a buddy, as the desktop's New buddy dialog asks it: a name, a body and a color, how Auto picks its model,
 * and the most it may do. What it is for, it asks in its first chat.
 */
export function NewBuddyScreen() {
  const navigation = useNavigation();
  const link = useLink();
  const snapshot = useQuietSnapshot();
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const team = (snapshot.projection?.buddies ?? []).filter((buddy) => !buddy.archived);
  const [name, setName] = useState("");
  const [color, setColor] = useState<BuddyColor>(() => freeColor(team));
  const [look, setLook] = useState<BuddyLook>(() => freeLook(team));
  const [quality, setQuality] = useState<BuddyQuality>(snapshot.projection?.buddySettings?.quality ?? "balanced");
  const [access, setAccess] = useState<PermissionMode>(DEFAULT_BUDDY_ACCESS);
  const [tried, setTried] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const online = snapshot.state.kind === "online";

  const trimmed = name.trim();
  const taken = team.some((buddy) => buddy.name.toLowerCase() === trimmed.toLowerCase());
  const validName = trimmed ? BuddyName.safeParse(trimmed).success : false;
  const problem = !trimmed
    ? "Give it a name."
    : !validName
      ? "Use up to 24 letters, numbers, spaces, - or _."
      : taken
        ? `Another buddy is already called ${trimmed}.`
        : undefined;

  const create = async () => {
    setTried(true);
    if (problem) return;
    setSaving(true);
    setError(undefined);
    const buddyId = newId();
    const outcome = await sendCommand(
      link,
      {
        type: "buddy.create",
        buddy: {
          buddyId,
          name: trimmed,
          color,
          look,
          role: "buddy",
          engine: { mode: "auto", quality },
          permissionMode: access,
          maxActiveJobs: 2,
          handoffs: [],
        },
      },
      "The buddy could not be made.",
    );
    setSaving(false);
    if (outcome.ok) navigation.replace({ name: "buddy", buddyId });
    else setError(outcome.error);
  };

  const hex = BUDDY_HEX[color];
  return (
    <KeyboardAvoidingView behavior="padding" style={[local.screen, { backgroundColor: palette.canvas }]}>
      <Header title="New buddy" onBack={navigation.back} />
      <ScrollView
        contentContainerStyle={[local.content, { paddingBottom: insets.bottom + space.xxl }]}
        keyboardShouldPersistTaps="handled"
      >
        <View style={local.hero}>
          <View style={[local.stage, { backgroundColor: `${hex}26` }]}>
            <PixelBuddy look={look} color={hex} mood="idle" size={104} />
          </View>
          <Text style={[local.heroName, { color: trimmed ? palette.text : palette.dim }]} numberOfLines={1}>
            {trimmed || "Your new buddy"}
          </Text>
        </View>

        <Field
          label="Name"
          value={name}
          onChangeText={setName}
          placeholder="Such as Ivy"
          maxLength={24}
          autoCapitalize="words"
          error={tried ? problem : undefined}
        />

        <View style={local.group}>
          <Text style={[local.label, { color: palette.muted }]}>Body</Text>
          <View style={local.looks} accessibilityRole="radiogroup" accessibilityLabel="Body">
            {BUDDY_LOOKS.map((option) => {
              const on = option === look;
              return (
                <Tappable
                  key={option}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: on }}
                  accessibilityLabel={option}
                  onPress={() => setLook(option)}
                  focusRadius={radius.md}
                  style={[
                    local.look,
                    {
                      backgroundColor: on ? palette.surface : palette.well,
                      borderColor: on ? palette.accent : "transparent",
                    },
                  ]}
                >
                  <PixelBuddy look={option} color={hex} mood="idle" size={40} />
                </Tappable>
              );
            })}
          </View>
        </View>

        <View style={local.group}>
          <Text style={[local.label, { color: palette.muted }]}>Color</Text>
          <View style={local.colors} accessibilityRole="radiogroup" accessibilityLabel="Color">
            {BUDDY_COLORS.map((option) => {
              const on = option === color;
              return (
                <Tappable
                  key={option}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: on }}
                  accessibilityLabel={option}
                  onPress={() => setColor(option)}
                  focusRadius={radius.round}
                  style={[local.swatchRing, { borderColor: on ? palette.text : "transparent" }]}
                >
                  <View style={[local.swatch, { backgroundColor: BUDDY_HEX[option] }]}>
                    {on ? <Icon name="check" size={14} color="#16151a" strokeWidth={2.5} /> : null}
                  </View>
                </Tappable>
              );
            })}
          </View>
        </View>

        <View style={local.group}>
          <Text style={[local.label, { color: palette.muted }]}>Model</Text>
          <Segmented<BuddyQuality>
            label="How Auto picks its model"
            value={quality}
            onChange={setQuality}
            options={QUALITY_LEVELS.map((level) => ({ value: level.value, label: level.label }))}
          />
          <Text style={[local.hint, { color: palette.muted }]}>
            {`Auto: ${QUALITY_LEVELS.find((level) => level.value === quality)?.description.toLowerCase()}. Pick an agent later in its settings.`}
          </Text>
        </View>

        <View style={local.group}>
          <Text style={[local.label, { color: palette.muted }]}>Most it may do</Text>
          <Segmented<PermissionMode>
            label="Most it may do"
            value={access}
            onChange={setAccess}
            options={BUDDY_ACCESS.map((entry) => ({ value: entry.value, label: entry.label }))}
          />
          <Text style={[local.hint, { color: palette.muted }]}>
            {BUDDY_ACCESS.find((entry) => entry.value === access)?.description}
          </Text>
          {access === "full-access" ? (
            <Text style={[local.hint, { color: palette.tones.amber.ink }]}>{FULL_ACCESS_WARNING}</Text>
          ) : null}
        </View>

        {error ? <Notice tone="error" message={error} /> : null}
        <Button
          label={trimmed ? `Make ${trimmed}` : "Make buddy"}
          variant="primary"
          busy={saving}
          disabled={!online}
          onPress={() => void create()}
        />
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const local = StyleSheet.create({
  screen: { flex: 1 },
  content: { paddingHorizontal: space.lg, paddingTop: space.sm, gap: space.xl },
  hero: { alignItems: "center", gap: space.md },
  stage: { width: 148, height: 148, borderRadius: 74, alignItems: "center", justifyContent: "center" },
  heroName: { ...type.title, fontWeight: "700" },
  group: { gap: space.sm },
  label: { ...type.footnote, fontWeight: "600", paddingHorizontal: space.xs },
  hint: { ...type.meta, paddingHorizontal: space.xs },
  looks: { flexDirection: "row", flexWrap: "wrap", gap: space.sm },
  look: {
    width: 56,
    height: 56,
    borderRadius: radius.md,
    borderWidth: 2,
    alignItems: "center",
    justifyContent: "center",
  },
  colors: { flexDirection: "row", flexWrap: "wrap", gap: space.xs },
  swatchRing: {
    width: TAP,
    height: TAP,
    borderRadius: TAP / 2,
    borderWidth: 2,
    alignItems: "center",
    justifyContent: "center",
  },
  swatch: { width: 32, height: 32, borderRadius: 16, alignItems: "center", justifyContent: "center" },
});
