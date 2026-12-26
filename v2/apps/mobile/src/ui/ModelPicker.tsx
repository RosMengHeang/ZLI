import { reasoningHint, reasoningLabel } from "@zli-v2/client-runtime";
import { type PermissionMode, permissionProblem } from "@zli-v2/contracts";
import { useEffect, useMemo, useState } from "react";
import { FlatList, ScrollView, StyleSheet, Text, TextInput, useWindowDimensions, View } from "react-native";

import { accountTag, type FoundProvider, filterModelOptions, type ProviderAccountOption } from "../lib/models.js";
import { PERMISSIONS, permissionColor, permissionOption } from "../lib/permissions.js";
import { radius, space, TAP, type, usePalette } from "../theme.js";
import { Button, Sheet, Tappable } from "./components.js";
import { Icon } from "./Icon.js";
import { ModelMark, ProviderMark } from "./ProviderMark.js";
import { meterLevel, ReasoningMeter } from "./ReasoningMeter.js";

export type { FoundProvider, ProviderAccountOption };
/** A model of one agent (and optionally a specific saved account). `model` undefined is the agent's own default. */
export type ModelChoice = { provider: string; model: string | undefined; accountId?: string | undefined };

/**
 * Provider -> Account -> Model picker with instant cross-provider search, plus Reasoning and Permissions.
 * Matches desktop's AgentModelPicker flow on a phone sheet.
 */
type AccountTile = {
  key: string;
  provider: string;
  displayName: string;
  accountId: string | undefined;
  accountLabel: string | undefined;
  /** Two-letter badge tucked on the bottom-right corner of the provider logo when a provider has 2+ accounts. */
  tag: string | undefined;
  plan: string | undefined;
  models: FoundProvider["models"];
};

type SubView = "models" | "reasoning" | "permissions";

/**
 * Minimalist, high-scale Agent & Model picker built for 10+ accounts and 80+ models per provider:
 * - One calm horizontal row of squircle logo tiles with desktop-style bottom-right 2-letter badges.
 * - Instant search bar right above a virtualized FlatList so 80+ models filter and scroll at 60fps.
 * - Clean 1-line footer for Reasoning and Permissions that opens dedicated labeled controls on demand.
 */
export function ModelPicker({
  visible,
  onClose,
  providers,
  accounts = [],
  value,
  onModel,
  modelNote,
  agentSwitchBlocked,
  agentSwitchNote,
  levels,
  defaultLevel,
  effort,
  onEffort,
  permission,
  onPermission,
  permissionNote,
  modelOnly = false,
}: {
  visible: boolean;
  onClose: () => void;
  providers: readonly FoundProvider[];
  /** Saved accounts per provider (from plan limits / accounts). */
  accounts?: readonly ProviderAccountOption[] | undefined;
  value: ModelChoice;
  /** Absent when the model cannot change, with `modelNote` saying why. */
  onModel?: ((choice: ModelChoice) => void) | undefined;
  modelNote?: string | undefined;
  /** When set, lets the user browse other providers/accounts but holds switching until the turn finishes. */
  agentSwitchBlocked?: string | undefined;
  /** What picking another provider or account does, shown while one is open. */
  agentSwitchNote?: string | undefined;
  levels: readonly string[];
  defaultLevel?: string | undefined;
  effort: string | undefined;
  /** `null` picks the model's own level. */
  onEffort: (level: string | null) => void;
  permission: PermissionMode;
  /** Absent when permissions cannot change mid-chat, with `permissionNote` saying why. */
  onPermission?: ((mode: PermissionMode) => void) | undefined;
  permissionNote?: string | undefined;
  /** Leaves out Reasoning and Permissions, for a choice that carries neither. */
  modelOnly?: boolean;
}) {
  const palette = usePalette();
  const { height } = useWindowDimensions();

  const tiles = useMemo<AccountTile[]>(() => {
    const list: AccountTile[] = [];
    for (const candidate of providers) {
      const provAccounts = accounts.filter((entry) => entry.provider === candidate.provider);
      if (provAccounts.length > 1) {
        for (const acc of provAccounts) {
          list.push({
            key: `${candidate.provider}:${acc.accountId}`,
            provider: candidate.provider,
            displayName: candidate.displayName,
            accountId: acc.accountId,
            accountLabel: acc.label,
            tag: accountTag(acc.label),
            plan: acc.plan,
            models: candidate.models,
          });
        }
      } else {
        const only = provAccounts[0];
        list.push({
          key: `${candidate.provider}:${only?.accountId ?? "usual"}`,
          provider: candidate.provider,
          displayName: candidate.displayName,
          accountId: only?.accountId,
          accountLabel: only && only.label !== "Default" ? only.label : undefined,
          tag: only && only.label !== "Default" ? accountTag(only.label) : undefined,
          plan: only?.plan,
          models: candidate.models,
        });
      }
    }
    return list;
  }, [providers, accounts]);

  const ownKey = useMemo(() => {
    const exact = tiles.find(
      (entry) => entry.provider === value.provider && (entry.accountId ?? "usual") === (value.accountId ?? "usual"),
    );
    return exact?.key ?? tiles.find((entry) => entry.provider === value.provider)?.key ?? tiles[0]?.key ?? "";
  }, [tiles, value.provider, value.accountId]);

  const [selectedKey, setSelectedKey] = useState(ownKey);
  const [subView, setSubView] = useState<SubView>("models");
  const [query, setQuery] = useState("");
  const [searchFocused, setSearchFocused] = useState(false);

  useEffect(() => {
    if (visible) {
      setSelectedKey(ownKey);
      setSubView("models");
      setQuery("");
    }
  }, [visible, ownKey]);

  const active = tiles.find((entry) => entry.key === selectedKey) ?? tiles[0];
  const searching = query.trim().length > 0;
  const rows = useMemo(
    () => filterModelOptions(providers, active?.provider ?? value.provider, query),
    [providers, active?.provider, value.provider, query],
  );
  const activeModelCount = active?.models?.length ?? rows.length;
  const totalModels = useMemo(
    () => providers.reduce((sum, entry) => sum + (entry.models?.length ?? 0), 0),
    [providers],
  );
  const showSearch = Boolean(onModel) && (totalModels > 4 || providers.length > 1);
  const isDifferentAgent = (providerId: string, accountId: string | undefined) => {
    if (providerId !== value.provider) return true;
    const currentAcc = value.accountId ?? "usual";
    const nextAcc = accountId ?? "usual";
    return currentAcc !== nextAcc;
  };
  const picked = (providerId: string, accountId: string | undefined, id: string | undefined) =>
    !isDifferentAgent(providerId, accountId) && value.model === id;
  const viewingOtherAgent = active ? isDifferentAgent(active.provider, active.accountId) : false;
  const chosen = permissionOption(permission);
  const effortLabel = effort ? reasoningLabel(effort) : defaultLevel ? reasoningLabel(defaultLevel) : "Default";

  const sheetTitle = subView === "reasoning" ? "Reasoning" : subView === "permissions" ? "Permissions" : "Model";

  const headerRight =
    subView !== "models" ? (
      <Tappable
        accessibilityRole="button"
        accessibilityLabel="Back to models"
        onPress={() => setSubView("models")}
        hitSlop={8}
        focusRadius={radius.round}
        style={({ pressed }) => [
          local.backPill,
          { backgroundColor: pressed ? palette.overlay : palette.well, borderColor: palette.border },
        ]}
      >
        <Text style={[local.doneText, { color: palette.text }]}>Back</Text>
      </Tappable>
    ) : (
      <Tappable
        accessibilityRole="button"
        accessibilityLabel="Done"
        onPress={onClose}
        hitSlop={8}
        focusRadius={radius.round}
        style={({ pressed }) => [
          local.doneBtn,
          { backgroundColor: pressed ? palette.primaryPressed : palette.primary },
        ]}
      >
        <Text style={[local.doneText, { color: palette.primaryInk }]}>Done</Text>
      </Tappable>
    );

  return (
    <Sheet visible={visible} title={sheetTitle} onClose={onClose} headerRight={headerRight}>
      {subView === "reasoning" ? (
        <View style={local.subBody}>
          {[undefined, ...levels].map((level) => {
            const on = effort === level;
            const label = level ? reasoningLabel(level) : "Default";
            const hint = level
              ? reasoningHint(level)
              : defaultLevel
                ? `Model default (${reasoningLabel(defaultLevel)})`
                : "Let the model decide";
            return (
              <Tappable
                key={level ?? "default"}
                accessibilityRole="radio"
                accessibilityState={{ checked: on }}
                accessibilityLabel={label}
                onPress={() => {
                  onEffort(level ?? null);
                  setSubView("models");
                }}
                focusRadius={14}
                style={({ pressed }) => [
                  local.optionRow,
                  {
                    backgroundColor: on ? palette.well : pressed ? palette.raised : "transparent",
                    borderColor: on ? palette.borderStrong : palette.border,
                  },
                ]}
              >
                <ReasoningMeter
                  filled={meterLevel(level, levels)}
                  color={on ? palette.text : palette.muted}
                  dim={palette.borderStrong}
                  size={16}
                />
                <View style={local.optionText}>
                  <Text style={[local.optionTitle, { color: palette.text, fontWeight: on ? "600" : "500" }]}>
                    {label}
                  </Text>
                  {hint ? <Text style={[local.optionSub, { color: palette.dim }]}>{hint}</Text> : null}
                </View>
                <View style={local.check}>
                  {on ? <Icon name="check" size={17} color={palette.accent} strokeWidth={2.5} /> : null}
                </View>
              </Tappable>
            );
          })}
        </View>
      ) : subView === "permissions" ? (
        <View style={local.subBody}>
          {PERMISSIONS.map((option) => {
            const on = option.mode === permission;
            const problem = permissionProblem(value.provider, option.mode);
            const locked = !onPermission || problem !== undefined;
            return (
              <Tappable
                key={option.mode}
                accessibilityRole="radio"
                accessibilityState={{ checked: on, disabled: locked }}
                accessibilityLabel={option.label}
                disabled={locked}
                onPress={() => {
                  onPermission?.(option.mode);
                  setSubView("models");
                }}
                focusRadius={14}
                style={({ pressed }) => [
                  local.optionRow,
                  {
                    backgroundColor: on ? palette.well : pressed ? palette.raised : "transparent",
                    borderColor: on ? palette.borderStrong : palette.border,
                    opacity: locked ? 0.5 : 1,
                  },
                ]}
              >
                <Icon name={option.icon} size={17} color={permissionColor(option.mode, palette)} />
                <View style={local.optionText}>
                  <Text style={[local.optionTitle, { color: palette.text, fontWeight: on ? "600" : "500" }]}>
                    {option.label}
                  </Text>
                  <Text style={[local.optionSub, { color: palette.dim }]}>{problem ?? option.description}</Text>
                </View>
                <View style={local.check}>
                  {on ? <Icon name="check" size={17} color={palette.accent} strokeWidth={2.5} /> : null}
                </View>
              </Tappable>
            );
          })}
          {permissionProblem(value.provider, "supervised") ? (
            <Text style={[local.note, { color: palette.dim }]}>
              New chats start in Read only when your default is a level this agent lacks.
            </Text>
          ) : null}
          {!onPermission && permissionNote ? (
            <Text style={[local.note, { color: palette.dim }]}>{permissionNote}</Text>
          ) : null}
        </View>
      ) : (
        <>
          {tiles.length > 1 ? (
            <View style={local.stripWrap}>
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                keyboardShouldPersistTaps="handled"
                contentContainerStyle={local.strip}
                accessibilityRole="tablist"
              >
                {tiles.map((tile) => {
                  const on = tile.key === active?.key;
                  const isCurrent = tile.key === ownKey;
                  return (
                    <Tappable
                      key={tile.key}
                      accessibilityRole="tab"
                      accessibilityState={{ selected: on }}
                      accessibilityLabel={
                        tile.accountLabel ? `${tile.displayName}, ${tile.accountLabel}` : tile.displayName
                      }
                      onPress={() => {
                        setSelectedKey(tile.key);
                        if (searching) setQuery("");
                      }}
                      focusRadius={14}
                      style={({ pressed }) => [
                        local.logoTile,
                        {
                          backgroundColor: on ? palette.surface : pressed ? palette.overlay : palette.well,
                          borderColor: on ? palette.accent : isCurrent ? palette.borderStrong : "transparent",
                          borderWidth: on ? 1.5 : 1,
                        },
                      ]}
                    >
                      <ProviderMark provider={tile.provider} size={20} color={palette.text} />
                      {tile.tag ? (
                        <View
                          style={[
                            local.cornerTag,
                            {
                              backgroundColor: on ? palette.primary : palette.surface,
                              borderColor: on ? palette.surface : palette.border,
                            },
                          ]}
                        >
                          <Text style={[local.cornerTagText, { color: on ? palette.primaryInk : palette.text }]}>
                            {tile.tag}
                          </Text>
                        </View>
                      ) : null}
                    </Tappable>
                  );
                })}
              </ScrollView>

              {active && !searching ? (
                <View style={local.activeLine}>
                  <Text style={[local.activeName, { color: palette.muted }]} numberOfLines={1}>
                    {active.accountLabel ? `${active.displayName} · ${active.accountLabel}` : active.displayName}
                  </Text>
                  {active.plan ? <Text style={[local.activePlan, { color: palette.dim }]}>{active.plan}</Text> : null}
                </View>
              ) : null}
            </View>
          ) : null}

          {showSearch ? (
            <View style={local.searchWrap}>
              <View
                style={[
                  local.searchBar,
                  {
                    backgroundColor: palette.well,
                    borderColor: searchFocused ? palette.accent : "transparent",
                  },
                ]}
              >
                <Icon name="search" size={14} color={palette.dim} />
                <TextInput
                  accessibilityLabel="Search models"
                  value={query}
                  onChangeText={setQuery}
                  onFocus={() => setSearchFocused(true)}
                  onBlur={() => setSearchFocused(false)}
                  placeholder={activeModelCount > 8 ? `Search ${activeModelCount} models…` : "Search models…"}
                  placeholderTextColor={palette.dim}
                  selectionColor={palette.accent}
                  cursorColor={palette.accent}
                  autoCapitalize="none"
                  autoCorrect={false}
                  returnKeyType="search"
                  style={[local.searchInput, { color: palette.text }]}
                />
                {searching ? (
                  <Tappable
                    accessibilityRole="button"
                    accessibilityLabel="Clear search"
                    onPress={() => setQuery("")}
                    hitSlop={8}
                    focusRadius={radius.round}
                    style={({ pressed }) => [local.clearBtn, pressed ? { backgroundColor: palette.overlay } : null]}
                  >
                    <Icon name="x" size={13} color={palette.muted} />
                  </Tappable>
                ) : null}
              </View>
            </View>
          ) : null}

          {viewingOtherAgent && agentSwitchBlocked ? (
            <Text style={[local.blockedNote, { color: palette.tones.amber.ink }]}>{agentSwitchBlocked}</Text>
          ) : viewingOtherAgent && agentSwitchNote ? (
            <Text style={[local.blockedNote, { color: palette.dim }]}>{agentSwitchNote}</Text>
          ) : null}

          <FlatList
            data={rows}
            keyExtractor={(row) => `${row.provider}:${row.id ?? "default"}`}
            style={{ maxHeight: height * 0.44 }}
            contentContainerStyle={local.list}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
            initialNumToRender={14}
            maxToRenderPerBatch={16}
            windowSize={7}
            ListEmptyComponent={
              <View style={local.noMatch}>
                <Text
                  style={[local.noMatchText, { color: palette.muted }]}
                >{`No models match "${query.trim()}".`}</Text>
                <Button label="Clear search" variant="secondary" onPress={() => setQuery("")} />
              </View>
            }
            renderItem={({ item: row }) => {
              const rowAccount =
                !searching && active && row.provider === active.provider ? active.accountId : undefined;
              const on = picked(row.provider, rowAccount, row.id);
              const blocked = Boolean(agentSwitchBlocked) && isDifferentAgent(row.provider, rowAccount);
              const disabled = !onModel || blocked;
              return (
                <Tappable
                  accessibilityRole="radio"
                  accessibilityState={{ checked: on, disabled }}
                  accessibilityLabel={`${row.label}${row.isDefault ? ", default" : ""}${searching && providers.length > 1 ? `, ${row.providerName}` : ""}`}
                  disabled={disabled}
                  onPress={() => {
                    onModel?.({
                      provider: row.provider,
                      model: row.id,
                      ...(rowAccount ? { accountId: rowAccount } : {}),
                    });
                  }}
                  focusRadius={12}
                  style={({ pressed }) => [
                    local.model,
                    {
                      backgroundColor: on ? palette.well : pressed ? palette.raised : "transparent",
                      opacity: disabled ? 0.45 : 1,
                    },
                  ]}
                >
                  <ModelMark id={row.id} label={row.label} size={18} color={on ? palette.text : palette.muted} />
                  <View style={local.modelText}>
                    <View style={local.modelNameRow}>
                      <Text
                        style={[local.modelName, { color: palette.text, fontWeight: on ? "600" : "400" }]}
                        numberOfLines={1}
                      >
                        {row.label}
                      </Text>
                      {row.isDefault && row.id !== undefined ? (
                        <Text style={[local.tagText, { color: palette.dim }]}>Default</Text>
                      ) : null}
                    </View>
                    {searching && providers.length > 1 ? (
                      <Text style={[local.providerSub, { color: palette.dim }]} numberOfLines={1}>
                        {row.providerName}
                      </Text>
                    ) : null}
                  </View>
                  <View style={local.check}>
                    {on ? <Icon name="check" size={16} color={palette.accent} strokeWidth={2.5} /> : null}
                  </View>
                </Tappable>
              );
            }}
          />

          {modelNote ? <Text style={[local.note, { color: palette.dim }]}>{modelNote}</Text> : null}

          <View style={[local.footerBar, { borderTopColor: palette.separator }, modelOnly ? local.hidden : null]}>
            {levels.length > 0 ? (
              <Tappable
                accessibilityRole="button"
                accessibilityLabel={`Reasoning: ${effortLabel}`}
                onPress={() => setSubView("reasoning")}
                focusRadius={radius.round}
                style={({ pressed }) => [
                  local.footerChip,
                  { backgroundColor: pressed ? palette.overlay : palette.well },
                ]}
              >
                <ReasoningMeter
                  filled={meterLevel(effort, levels)}
                  color={palette.text}
                  dim={palette.borderStrong}
                  size={14}
                />
                <Text style={[local.footerChipText, { color: palette.text }]} numberOfLines={1}>
                  {effortLabel}
                </Text>
                <Icon name="chevronRight" size={13} color={palette.dim} />
              </Tappable>
            ) : null}
            <Tappable
              accessibilityRole="button"
              accessibilityLabel={`Permissions: ${chosen?.label ?? permission}`}
              onPress={() => setSubView("permissions")}
              focusRadius={radius.round}
              style={({ pressed }) => [local.footerChip, { backgroundColor: pressed ? palette.overlay : palette.well }]}
            >
              {chosen ? <Icon name={chosen.icon} size={14} color={permissionColor(chosen.mode, palette)} /> : null}
              <Text style={[local.footerChipText, { color: palette.text }]} numberOfLines={1}>
                {chosen?.label ?? permission}
              </Text>
              <Icon name="chevronRight" size={13} color={palette.dim} />
            </Tappable>
          </View>
        </>
      )}
    </Sheet>
  );
}

const local = StyleSheet.create({
  doneBtn: {
    minHeight: 32,
    paddingHorizontal: 14,
    borderRadius: radius.round,
    alignItems: "center",
    justifyContent: "center",
  },
  backPill: {
    minHeight: 32,
    paddingHorizontal: 14,
    borderRadius: radius.round,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  doneText: { ...type.meta, fontWeight: "600" },
  stripWrap: { paddingBottom: space.xs + 2, gap: 6 },
  strip: { paddingHorizontal: space.md, paddingTop: 2, paddingBottom: 4, gap: 10 },
  logoTile: {
    position: "relative",
    width: 44,
    height: 44,
    borderRadius: 14,
    alignItems: "center",
    justifyContent: "center",
  },
  cornerTag: {
    position: "absolute",
    right: -4,
    bottom: -4,
    minWidth: 20,
    height: 15,
    paddingHorizontal: 3.5,
    borderRadius: 7.5,
    borderWidth: 1.5,
    alignItems: "center",
    justifyContent: "center",
  },
  cornerTagText: {
    fontSize: 8.5,
    lineHeight: 10,
    fontWeight: "800",
    letterSpacing: 0.2,
  },
  activeLine: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: space.md + 2,
  },
  activeName: { ...type.caption, fontWeight: "600", flexShrink: 1 },
  activePlan: { ...type.caption },
  searchWrap: { paddingHorizontal: space.md, paddingBottom: space.sm },
  searchBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    minHeight: 38,
    paddingHorizontal: 12,
    borderRadius: 12,
    borderWidth: 1,
  },
  searchInput: { flex: 1, ...type.footnote, paddingVertical: 6 },
  clearBtn: { width: 22, height: 22, borderRadius: 11, alignItems: "center", justifyContent: "center" },
  blockedNote: { ...type.caption, fontWeight: "500", paddingHorizontal: space.lg, paddingBottom: space.xs },
  list: { paddingHorizontal: space.md, paddingBottom: space.sm, gap: 2 },
  noMatch: { alignItems: "center", paddingVertical: space.lg, gap: space.xs },
  noMatchText: { ...type.footnote },
  model: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    minHeight: TAP,
    paddingHorizontal: space.md,
    paddingVertical: 6,
    borderRadius: 12,
  },
  modelText: { flex: 1, minWidth: 0, gap: 1 },
  modelNameRow: { flexDirection: "row", alignItems: "center", gap: space.sm },
  modelName: { ...type.body, flexShrink: 1 },
  providerSub: { ...type.caption },
  tagText: { ...type.caption, fontWeight: "500" },
  check: { width: 18, marginLeft: "auto", alignItems: "flex-end" },
  note: { ...type.caption, paddingHorizontal: space.lg, paddingTop: space.xs },
  hidden: { display: "none" },
  footerBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    paddingHorizontal: space.md,
    paddingTop: space.sm + 2,
    paddingBottom: space.xs,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  footerChip: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    minHeight: 36,
    paddingHorizontal: 12,
    borderRadius: radius.round,
  },
  footerChipText: { ...type.meta, fontWeight: "600", flexShrink: 1 },
  subBody: { paddingHorizontal: space.md, paddingBottom: space.md, gap: 6 },
  optionRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    minHeight: TAP + 8,
    paddingHorizontal: space.md,
    paddingVertical: 10,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  optionText: { flex: 1, minWidth: 0, gap: 2 },
  optionTitle: { ...type.body },
  optionSub: { ...type.caption },
});

/**
 * Model, reasoning and permissions in one clean rounded pill chip. Opens the Agent & Model picker.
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
      accessibilityHint="Picks the provider, account, model, reasoning and permissions"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      focusRadius={radius.round}
      style={({ pressed }) => [
        chipStyles.chip,
        {
          backgroundColor: pressed ? palette.overlay : palette.well,
          opacity: disabled ? 0.45 : 1,
        },
      ]}
    >
      <ModelMark id={model} label={label} size={15} color={palette.text} />
      <Text style={[chipStyles.label, { color: palette.text }]} numberOfLines={1}>
        {label}
      </Text>
      {levels.length > 0 ? (
        <ReasoningMeter
          filled={meterLevel(effort, levels)}
          color={effort ? palette.text : palette.muted}
          dim={palette.borderStrong}
          size={13}
        />
      ) : null}
      {chosen ? <Icon name={chosen.icon} size={13} color={permissionColor(chosen.mode, palette)} /> : null}
      <Icon name="chevronDown" size={12} color={palette.dim} />
    </Tappable>
  );
}

const chipStyles = StyleSheet.create({
  chip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minHeight: 34,
    maxWidth: "100%",
    paddingHorizontal: space.sm + 2,
    borderRadius: radius.round,
  },
  label: { ...type.meta, fontWeight: "600", flexShrink: 1 },
});
