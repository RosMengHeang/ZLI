import { reasoningHint, reasoningLabel } from "@zli-v2/client-runtime";
import type { PermissionMode, ProviderDiscovery } from "@zli-v2/contracts";
import { useEffect, useState } from "react";
import { ScrollView, StyleSheet, Text, useWindowDimensions, View } from "react-native";

import { PERMISSIONS, permissionColor, permissionOption } from "../lib/permissions.js";
import { radius, space, TAP, type, usePalette } from "../theme.js";
import { Button, Segmented, Sheet, Tappable } from "./components.js";
import { Icon } from "./Icon.js";
import { ModelMark, ProviderMark } from "./ProviderMark.js";
import { meterLevel, ReasoningMeter } from "./ReasoningMeter.js";

export type FoundProvider = Extract<ProviderDiscovery, { status: "found" }>;
/** A model of one agent. `model` undefined is the agent's own default. */
export type ModelChoice = { provider: string; model: string | undefined };

/**
 * One sheet for everything about who answers: the agent (as tabs, only when there is more than one), its models as
 * a plain list with a check, then reasoning as a row of pills and permissions as a three-way switch. Each pick takes
 * effect at once and the sheet stays open, so the person sees the whole setup before choosing Done.
 */
export function ModelPicker({
  visible,
  onClose,
  providers,
  value,
  onModel,
  modelNote,
  levels,
  defaultLevel,
  effort,
  onEffort,
  permission,
  onPermission,
  permissionNote,
}: {
  visible: boolean;
  onClose: () => void;
  providers: readonly FoundProvider[];
  value: ModelChoice;
  /** Absent when the model cannot change, with `modelNote` saying why. */
  onModel?: ((choice: ModelChoice) => void) | undefined;
  modelNote?: string | undefined;
  levels: readonly string[];
  defaultLevel?: string | undefined;
  effort: string | undefined;
  /** `null` picks the model's own level. */
  onEffort: (level: string | null) => void;
  permission: PermissionMode;
  /** Absent when permissions cannot change mid-chat, with `permissionNote` saying why. */
  onPermission?: ((mode: PermissionMode) => void) | undefined;
  permissionNote?: string | undefined;
}) {
  const palette = usePalette();
  const { height } = useWindowDimensions();
  const [tab, setTab] = useState(value.provider);
  useEffect(() => {
    if (visible) setTab(value.provider);
  }, [visible, value.provider]);

  const agent = providers.find((candidate) => candidate.provider === tab) ?? providers[0];
  const models = agent?.models ?? [];
  const listsDefault = models.some((model) => model.isDefault);
  const rows: { id: string | undefined; label: string; isDefault: boolean }[] = [
    ...(listsDefault ? [] : [{ id: undefined, label: "Default model", isDefault: true }]),
    ...models.map((model) => ({ id: model.id, label: model.label, isDefault: model.isDefault === true })),
  ];
  const picked = (id: string | undefined) => value.provider === agent?.provider && value.model === id;
  const chosen = permissionOption(permission);
  const hint = effort ? reasoningHint(effort) : undefined;

  return (
    <Sheet visible={visible} title="Model" onClose={onClose}>
      {providers.length > 1 && onModel ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={local.tabs}
          accessibilityRole="tablist"
        >
          {providers.map((candidate) => {
            const on = candidate.provider === agent?.provider;
            return (
              <Tappable
                key={candidate.provider}
                accessibilityRole="tab"
                accessibilityState={{ selected: on }}
                accessibilityLabel={candidate.displayName}
                onPress={() => setTab(candidate.provider)}
                focusRadius={radius.round}
                style={[
                  local.tab,
                  {
                    backgroundColor: on ? palette.surface : "transparent",
                    borderColor: on ? palette.borderStrong : palette.border,
                  },
                ]}
              >
                <ProviderMark provider={candidate.provider} size={16} color={on ? palette.text : palette.muted} />
                <Text style={[local.tabText, { color: on ? palette.text : palette.muted }]}>
                  {candidate.displayName}
                </Text>
              </Tappable>
            );
          })}
        </ScrollView>
      ) : null}

      <ScrollView style={{ maxHeight: height * 0.34 }} contentContainerStyle={local.list}>
        {rows.map((row) => {
          const on = picked(row.id);
          return (
            <Tappable
              key={row.id ?? "default"}
              accessibilityRole="radio"
              accessibilityState={{ checked: on, disabled: !onModel }}
              accessibilityLabel={`${row.label}${row.isDefault ? ", default" : ""}`}
              disabled={!onModel}
              onPress={() => agent && onModel?.({ provider: agent.provider, model: row.id })}
              focusRadius={radius.md}
              style={({ pressed }) => [
                local.model,
                { backgroundColor: on ? palette.surface : pressed ? palette.overlay : "transparent" },
                on ? { borderColor: palette.border } : null,
              ]}
            >
              <ModelMark id={row.id} label={row.label} size={22} color={on ? palette.text : palette.muted} />
              <Text style={[local.modelName, { color: palette.text }]} numberOfLines={1}>
                {row.label}
              </Text>
              {row.isDefault && row.id !== undefined ? (
                <View style={[local.tag, { backgroundColor: palette.well }]}>
                  <Text style={[local.tagText, { color: palette.muted }]}>Default</Text>
                </View>
              ) : null}
              <View style={local.check}>
                {on ? <Icon name="check" size={18} color={palette.accent} strokeWidth={2.5} /> : null}
              </View>
            </Tappable>
          );
        })}
      </ScrollView>
      {modelNote ? <Text style={[local.note, { color: palette.muted }]}>{modelNote}</Text> : null}

      {levels.length > 0 ? (
        <View style={local.section}>
          <View style={local.sectionHead}>
            <ReasoningMeter
              filled={meterLevel(effort, levels)}
              color={palette.text}
              dim={palette.borderStrong}
              size={16}
            />
            <Text style={[local.sectionTitle, { color: palette.text }]}>Reasoning</Text>
            <Text style={[local.sectionHint, { color: palette.muted }]} numberOfLines={1}>
              {hint ?? (defaultLevel ? `Model default, ${reasoningLabel(defaultLevel)}` : "Model default")}
            </Text>
          </View>
          <View style={local.pills} accessibilityRole="radiogroup" accessibilityLabel="Reasoning">
            {[undefined, ...levels].map((level) => {
              const on = effort === level;
              const label = level ? reasoningLabel(level) : "Default";
              return (
                <Tappable
                  key={level ?? "default"}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: on }}
                  accessibilityLabel={label}
                  onPress={() => onEffort(level ?? null)}
                  focusRadius={radius.round}
                  style={[local.pill, { backgroundColor: on ? palette.primary : palette.well }]}
                >
                  <Text style={[local.pillText, { color: on ? palette.primaryInk : palette.text }]}>{label}</Text>
                </Tappable>
              );
            })}
          </View>
        </View>
      ) : null}

      <View style={local.section}>
        <View style={local.sectionHead}>
          {chosen ? <Icon name={chosen.icon} size={16} color={permissionColor(chosen.mode, palette)} /> : null}
          <Text style={[local.sectionTitle, { color: palette.text }]}>Permissions</Text>
        </View>
        <View style={onPermission ? null : local.locked}>
          <Segmented<PermissionMode>
            label="Permissions"
            value={permission}
            onChange={(mode) => onPermission?.(mode)}
            options={PERMISSIONS.map((option) => ({
              value: option.mode,
              label: option.label,
              disabled: !onPermission,
            }))}
          />
        </View>
        <Text style={[local.note, local.flush, { color: palette.muted }]}>
          {onPermission ? chosen?.description : (permissionNote ?? chosen?.description)}
        </Text>
      </View>

      <View style={local.done}>
        <Button label="Done" variant="primary" onPress={onClose} />
      </View>
    </Sheet>
  );
}

const local = StyleSheet.create({
  tabs: { gap: space.sm, paddingHorizontal: space.md, paddingBottom: space.sm },
  tab: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs + 2,
    minHeight: 36,
    paddingHorizontal: space.md,
    borderRadius: radius.round,
    borderWidth: StyleSheet.hairlineWidth,
  },
  tabText: { ...type.footnote, fontWeight: "600" },
  list: { paddingHorizontal: space.sm, gap: 2 },
  model: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    minHeight: TAP + 4,
    paddingHorizontal: space.md,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: "transparent",
  },
  modelName: { ...type.body, fontWeight: "500", flexShrink: 1 },
  tag: { paddingHorizontal: 7, paddingVertical: 1, borderRadius: radius.round },
  tagText: { ...type.caption },
  check: { width: 20, marginLeft: "auto", alignItems: "flex-end" },
  note: { ...type.meta, paddingHorizontal: space.lg, paddingTop: space.xs },
  flush: { paddingHorizontal: space.xs },
  section: { gap: space.sm, paddingHorizontal: space.md, paddingTop: space.lg },
  sectionHead: { flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.xs },
  sectionTitle: { ...type.footnote, fontWeight: "600" },
  sectionHint: { ...type.meta, flex: 1, textAlign: "right" },
  pills: { flexDirection: "row", flexWrap: "wrap", gap: space.sm },
  pill: { minHeight: 36, paddingHorizontal: space.md + 2, borderRadius: radius.round, justifyContent: "center" },
  pillText: { ...type.footnote, fontWeight: "600" },
  locked: { opacity: 0.6 },
  done: { paddingHorizontal: space.md, paddingTop: space.lg },
});

/**
 * Model, reasoning and permissions in one chip: the maker's mark and the model, then the reasoning meter and the
 * permission's icon. It opens the ModelPicker, where all three are set together.
 */
export function ModelChip({
  model,
  label,
  levels,
  effort,
  permission,
  disabled = false,
  onPress,
}: {
  model: string | undefined;
  label: string;
  levels: readonly string[];
  effort: string | undefined;
  permission: PermissionMode;
  disabled?: boolean;
  onPress: () => void;
}) {
  const palette = usePalette();
  const chosen = permissionOption(permission);
  return (
    <Tappable
      accessibilityRole="button"
      accessibilityLabel={[
        `Model, ${label}`,
        levels.length > 0 ? `reasoning ${effort ? reasoningLabel(effort) : "default"}` : undefined,
        chosen ? `permissions ${chosen.label}` : undefined,
      ]
        .filter(Boolean)
        .join(", ")}
      accessibilityHint="Picks the model, reasoning and permissions"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      focusRadius={radius.sm}
      style={({ pressed }) => [
        chipStyles.chip,
        { backgroundColor: pressed ? palette.overlay : "transparent", opacity: disabled ? 0.45 : 1 },
      ]}
    >
      <ModelMark id={model} label={label} size={16} color={palette.text} />
      <Text style={[chipStyles.label, { color: palette.text }]} numberOfLines={1}>
        {label}
      </Text>
      {levels.length > 0 ? (
        <ReasoningMeter
          filled={meterLevel(effort, levels)}
          color={palette.muted}
          dim={palette.borderStrong}
          size={13}
        />
      ) : null}
      {chosen ? <Icon name={chosen.icon} size={14} color={permissionColor(chosen.mode, palette)} /> : null}
      <Icon name="chevronDown" size={14} color={palette.dim} />
    </Tappable>
  );
}

const chipStyles = StyleSheet.create({
  chip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minHeight: TAP,
    maxWidth: 240,
    flexShrink: 1,
    paddingHorizontal: space.sm,
    borderRadius: radius.sm,
  },
  label: { ...type.meta, fontWeight: "500", flexShrink: 1 },
});
