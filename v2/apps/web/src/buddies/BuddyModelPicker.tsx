import type { BuddyEngine, BuddyQuality, ProviderDiscovery, ProviderKind } from "@zli-v2/contracts";
import { useSavedAccounts } from "../accounts/accounts.js";
import { pickableDiscoveries, useOffList } from "../agent/agentsOff.js";
import { AgentModelPicker } from "../chat/AgentModelPicker.js";
import { otherAgents } from "../chat/agentModels.js";
import type { IconName } from "../ui/Icon.js";

/** Auto's three levels, from cheapest to strongest. */
export const QUALITY_LEVELS: readonly { value: BuddyQuality; label: string; description: string; icon: IconName }[] = [
  { value: "save", label: "Budget", description: "The cheapest model that can do the job", icon: "zap" },
  { value: "balanced", label: "Balanced", description: "The model each job needs", icon: "gauge" },
  { value: "best", label: "Best", description: "Stronger models, even for small jobs", icon: "sparkle" },
];

/**
 * Which model a buddy runs, in the same picker the chat uses: Auto first, at one of its levels, then each agent
 * and its models. A buddy without its own Auto level shows the team's.
 */
export function BuddyModelPicker({
  engine,
  providers,
  teamQuality,
  onChange,
  field = false,
  prefer = "below",
}: {
  engine: BuddyEngine;
  providers: readonly ProviderDiscovery[];
  teamQuality: BuddyQuality;
  onChange(engine: BuddyEngine): void;
  /** Full width like a form field; otherwise a quiet trigger like the chat's. */
  field?: boolean;
  /** Which side of the trigger the menu opens on when it fits there. */
  prefer?: "above" | "below";
}) {
  const current = engine.mode === "auto" ? undefined : engine.provider;
  const accounts = useSavedAccounts();
  // Agents switched off in Settings are not offered; a buddy already set to one keeps it.
  const pickable = pickableDiscoveries(providers, useOffList(), accounts);
  const discovery = providers.find((entry) => entry.provider === current);
  // The thinking level a locked buddy always runs; Auto and Prefer leave it to ZLI to size per job.
  const effort = engine.mode === "locked" ? engine.effort : undefined;
  const lock = (provider: string, model: string | undefined) =>
    onChange({
      mode: "locked",
      provider: provider as ProviderKind,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    });
  const lockedModel =
    engine.mode === "locked" && discovery?.status === "found"
      ? discovery.models?.find((entry) => entry.id === engine.model)
      : undefined;
  const effortLevels =
    engine.mode === "locked" && discovery?.status === "found"
      ? (lockedModel?.reasoningEfforts ?? discovery.reasoningEfforts)
      : undefined;
  const thinking =
    effortLevels && effortLevels.length > 0 && engine.mode === "locked"
      ? {
          noun: "Effort",
          levels: effortLevels,
          defaultLevel: lockedModel?.defaultReasoningEffort,
          value: engine.effort,
          onChange: (level: string | undefined) =>
            onChange({
              mode: "locked",
              provider: engine.provider,
              ...(engine.model ? { model: engine.model } : {}),
              ...(level ? { effort: level } : {}),
            }),
        }
      : undefined;
  return (
    <AgentModelPicker
      provider={current}
      agentName={discovery?.displayName ?? current ?? "Auto"}
      models={discovery?.status === "found" ? discovery.models : undefined}
      model={engine.mode === "locked" ? engine.model : undefined}
      others={otherAgents(pickable, "").map((agent) =>
        agent.provider === current ? { ...agent, current: true } : agent,
      )}
      locked={false}
      tooltip="Auto, or the agent and model this buddy always runs"
      onModelChange={(model) => current && lock(current, model)}
      onAgentChange={(provider, model) => lock(provider, model)}
      auto={{
        levels: QUALITY_LEVELS,
        value: engine.mode === "auto" ? (engine.quality ?? teamQuality) : undefined,
        onPick: (quality) => onChange({ mode: "auto", quality: quality as BuddyQuality }),
      }}
      {...(thinking ? { thinking } : {})}
      prefer={prefer}
      field={field}
    />
  );
}
