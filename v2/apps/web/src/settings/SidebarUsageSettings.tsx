import { HISTORY_RETENTION_DAYS, type PlanLimitProvider, type ProviderDiscovery } from "@zli-v2/contracts";

import { Fragment, useId } from "react";

import { providerDisplayName } from "../agent/providers.js";
import { AUTO_COMPACT_AT_CHOICES } from "../chat/compaction.js";
import { limitKey, limitProviders, showsReading, usePlanLimits } from "../limits/limits.js";
import { Select } from "../ui/Field.js";
import { ProviderMark } from "../ui/ProviderMark.js";
import { Switch } from "../ui/Switch.js";
import { formatTokens } from "../usage/usage.js";
import { AUTO_COMPACT_CHOICES, useAgentSettings } from "./agentSettings.js";
import { type AutoCompact, type SidebarLimits, updateAppSettings, useAppSettings } from "./appSettings.js";
import { SettingsGroup, SettingsRow, SettingsSkeleton } from "./SettingsLayout.js";

const AUTOMATIC = "automatic";

const NONE_FOUND =
  "None of your agents report plan limits yet. Sign in to Claude Code, Codex, Gemini CLI, Grok Build, Droid, Kimi Code, OpenCode Go, or Devin with a subscription, and it shows up here.";

/**
 * The plan limits card in the sidebar: whether it shows, which agent the folded line follows, and which
 * agents it lists. Only agents with a plan that reports limits are listed.
 */
export function SidebarUsageGroup({ providers: discovered }: { providers: readonly ProviderDiscovery[] | undefined }) {
  const { sidebarLimits, accountsOff } = useAppSettings();
  const limits = usePlanLimits();
  const providers = limits.status === "loading" ? [] : limitProviders(limits.readings);
  const loginsOf = (provider: PlanLimitProvider) =>
    limits.status === "loading"
      ? 0
      : limits.readings.filter(
          (reading) =>
            reading.provider === provider &&
            showsReading(reading) &&
            !accountsOff.includes(limitKey(reading.provider, reading.accountId)),
        ).length;
  const combine = (provider: PlanLimitProvider, together: boolean) =>
    change(({ combined = [], ...current }) => {
      const next = together ? [...combined, provider] : combined.filter((entry) => entry !== provider);
      return next.length > 0 ? { ...current, combined: next } : current;
    });
  const change = (next: (current: SidebarLimits) => SidebarLimits) =>
    updateAppSettings((current) => ({ ...current, sidebarLimits: next(current.sidebarLimits) }));
  const showAgent = (provider: PlanLimitProvider, shown: boolean) =>
    change((current) => ({
      ...current,
      hidden: shown ? current.hidden.filter((entry) => entry !== provider) : [...current.hidden, provider],
    }));
  const pinId = useId();
  const pinnable = providers.filter((provider) => !sidebarLimits.hidden.includes(provider));
  // A pin on an agent that is switched off or has no limits now reads as Automatic, and stays saved.
  const pinned = sidebarLimits.pinned && pinnable.includes(sidebarLimits.pinned) ? sidebarLimits.pinned : AUTOMATIC;
  const pin = (value: PlanLimitProvider | typeof AUTOMATIC) =>
    change(({ pinned: _previous, ...current }) => (value === AUTOMATIC ? current : { ...current, pinned: value }));

  return (
    <SettingsGroup
      title="Usage in the sidebar"
      description="How much of a plan's 5-hour, weekly, or monthly allowance each agent has used."
    >
      <Switch
        label="Show plan limits"
        hint="A line beside Settings with one limit and its reset. Click it to see every limit."
        checked={sidebarLimits.enabled}
        onChange={(enabled) => change((current) => ({ ...current, enabled }))}
      />
      <SettingsRow
        label="Agent in the footer"
        description="Automatic follows the selected agent. Pick one to always show its limit."
        htmlFor={pinId}
      >
        <Select<PlanLimitProvider | typeof AUTOMATIC>
          id={pinId}
          label="Agent in the footer"
          value={pinned}
          disabled={!sidebarLimits.enabled || pinnable.length === 0}
          options={[
            { value: AUTOMATIC, label: "Automatic" },
            ...pinnable.map((provider) => ({
              value: provider,
              label: providerDisplayName(provider, discovered),
              icon: <ProviderMark provider={provider} size={15} />,
            })),
          ]}
          onChange={pin}
        />
      </SettingsRow>
      {limits.status === "loading" ? (
        <SettingsSkeleton label="Checking your agents…" surface="inline" count={2} />
      ) : providers.length === 0 ? (
        <p className="settings-empty">{limits.status === "error" ? limits.message : NONE_FOUND}</p>
      ) : (
        providers.map((provider) => {
          const name = providerDisplayName(provider, discovered);
          const logins = loginsOf(provider);
          const shown = !sidebarLimits.hidden.includes(provider);
          return (
            <Fragment key={provider}>
              <Switch
                label={name}
                checked={shown}
                disabled={!sidebarLimits.enabled}
                onChange={(next) => showAgent(provider, next)}
              />
              {logins > 1 ? (
                <Switch
                  label={`One ring for all ${name} logins`}
                  hint={`Off gives each of the ${logins} logins its own ring and card, while the footer has room.`}
                  checked={sidebarLimits.combined?.includes(provider) ?? false}
                  disabled={!sidebarLimits.enabled || !shown}
                  onChange={(together) => combine(provider, together)}
                />
              ) : null}
            </Fragment>
          );
        })
      )}
    </SettingsGroup>
  );
}

const DEFAULT_CHOICE = "default";

/** When Claude summarizes older context in chat agents. The runtime keeps it and applies it to new Claude chats. */
export function ClaudeContextGroup() {
  const { state, save } = useAgentSettings();
  const id = useId();
  const saved = state.status === "ready" ? state.settings.claudeAutoCompactTokens : undefined;
  const choices = AUTO_COMPACT_CHOICES.some((choice) => choice.tokens === saved)
    ? AUTO_COMPACT_CHOICES
    : [...AUTO_COMPACT_CHOICES, { tokens: saved, label: `${formatTokens(saved ?? 0)} tokens` }];
  const description =
    state.status === "error"
      ? state.message
      : state.status === "ready" && state.saveError
        ? state.saveError
        : "Claude summarizes older messages once a chat reaches this size. Lower makes each message cost less, but Claude forgets older details sooner. Applies to Claude chats started after you change it.";
  return (
    <SettingsGroup title="Claude context">
      <SettingsRow
        label="Summarize older context at"
        description={description}
        descriptionTone={
          state.status === "error" || (state.status === "ready" && state.saveError) ? "warning" : undefined
        }
        htmlFor={id}
      >
        <Select<string>
          id={id}
          label="Summarize older context at"
          value={saved === undefined ? DEFAULT_CHOICE : String(saved)}
          disabled={state.status !== "ready"}
          options={choices.map((choice) => ({
            value: choice.tokens === undefined ? DEFAULT_CHOICE : String(choice.tokens),
            label: choice.label,
          }))}
          onChange={(value) => {
            if (state.status !== "ready") return;
            // Keeps the runtime's other settings: a save replaces all of them.
            const { claudeAutoCompactTokens: _previous, ...others } = state.settings;
            void save(value === DEFAULT_CHOICE ? others : { ...others, claudeAutoCompactTokens: Number(value) });
          }}
        />
      </SettingsRow>
    </SettingsGroup>
  );
}

const KEEP_ALL = "all";

/**
 * How much of the runtime's change log to keep. The log only grows, so a long-used ZLI can trim it; chats
 * and their messages live in the saved state, which trimming leaves alone.
 */
export function StorageGroup() {
  const { state, save } = useAgentSettings();
  const id = useId();
  const kept = state.status === "ready" ? state.settings.historyRetentionDays : undefined;
  const failed = state.status === "error" || (state.status === "ready" && state.saveError !== undefined);
  const description =
    state.status === "error"
      ? state.message
      : state.status === "ready" && state.saveError
        ? state.saveError
        : `ZLI logs every change it makes. With ${HISTORY_RETENTION_DAYS} days, entries older than that are deleted once a day to save disk space. Your chats and their messages stay.`;
  return (
    <SettingsGroup title="Storage">
      <SettingsRow
        label="Keep change history"
        description={description}
        descriptionTone={failed ? "warning" : undefined}
        htmlFor={id}
      >
        <Select<string>
          id={id}
          label="Keep change history"
          value={kept === undefined ? KEEP_ALL : String(kept)}
          disabled={state.status !== "ready"}
          options={[
            { value: KEEP_ALL, label: "Forever" },
            { value: String(HISTORY_RETENTION_DAYS), label: `${HISTORY_RETENTION_DAYS} days` },
          ]}
          onChange={(value) => {
            if (state.status !== "ready") return;
            const { historyRetentionDays: _previous, ...others } = state.settings;
            void save(value === KEEP_ALL ? others : { ...others, historyRetentionDays: HISTORY_RETENTION_DAYS });
          }}
        />
      </SettingsRow>
    </SettingsGroup>
  );
}

/** When ZLI compacts a chat by itself. Applies to every agent; the chat's own way of compacting is used. */
export function CompactingGroup() {
  const { autoCompact } = useAppSettings();
  const id = useId();
  const change = (next: Partial<AutoCompact>) =>
    updateAppSettings((current) => ({ ...current, autoCompact: { ...current.autoCompact, ...next } }));
  return (
    <SettingsGroup title="Compacting">
      <Switch
        label="Compact chats automatically"
        hint="After a turn ends, ZLI compacts a chat whose context is nearly full. Most agents compact with their own command. Gemini, Grok Build and Droid write a summary and carry on in a fresh session."
        checked={autoCompact.enabled}
        onChange={(enabled) => change({ enabled })}
      />
      <SettingsRow
        label="Compact when context reaches"
        description="Only counts agents that report how full their context is."
        htmlFor={id}
      >
        <Select<string>
          id={id}
          label="Compact when context reaches"
          value={String(autoCompact.at)}
          disabled={!autoCompact.enabled}
          options={AUTO_COMPACT_AT_CHOICES.map((at) => ({ value: String(at), label: `${Math.round(at * 100)}%` }))}
          onChange={(value) => change({ at: Number(value) })}
        />
      </SettingsRow>
    </SettingsGroup>
  );
}
