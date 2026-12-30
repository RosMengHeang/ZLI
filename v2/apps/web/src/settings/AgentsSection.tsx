import {
  type BuddyCommand,
  buddiesInOrder,
  DEFAULT_TEAM_DEFAULTS,
  type RuntimeProjection,
  type TeamDefaults,
  teamDefaults,
} from "@zli-v2/contracts";
import { useId, useState } from "react";

import { makeCommandId } from "../runtime/commandId.js";
import { useRuntime } from "../runtime/RuntimeProvider.js";
import { BuddyAvatar } from "../teammates/BuddyAvatar.js";
import { lookOf } from "../teammates/pixelBuddies.js";
import { Select } from "../ui/Field.js";
import { Icon } from "../ui/Icon.js";
import { Segmented } from "../ui/Segmented.js";
import { Switch } from "../ui/Switch.js";
import { AgentMessagesSection } from "./AgentMessagesSection.js";
import { SavedSecretsGroup } from "./SavedSecretsGroup.js";
import { SettingsGroup, SettingsPageHeader, SettingsRow } from "./SettingsLayout.js";

const PARALLEL = [1, 2, 3, 4, 5, 6] as const;
const ROUNDS = [0, 1, 2, 3] as const;
/** 0 is no limit. */
const BUDGETS = [0, 1, 5, 10, 25, 50, 100, 250].map((usd) => ({
  label: usd ? `$${usd}` : "No limit",
  value: String(usd),
}));

/**
 * Agents in one place: the buddies on the team, how far agents may reach each other, and how teams run by
 * default: whether a plan waits for the person, how many jobs run at once, and how many review rounds a task gets.
 */
export function AgentsSection({ projection }: { projection: RuntimeProjection | undefined }) {
  const { dispatch } = useRuntime();
  const ids = useId();
  const [problem, setProblem] = useState<string>();
  const buddies = projection ? buddiesInOrder(projection) : [];
  const defaults = projection ? teamDefaults(projection.buddySettings) : DEFAULT_TEAM_DEFAULTS;
  const jobs = projection?.buddySettings?.jobs;
  const send = async (command: BuddyCommand) => {
    setProblem(undefined);
    try {
      const response = await dispatch({
        protocolVersion: 1,
        commandId: makeCommandId(),
        command,
      });
      if (response?.accepted === false) setProblem(response.error.message);
    } catch (error) {
      setProblem(error instanceof Error ? error.message : "That did not save.");
    }
  };
  const save = (change: Partial<TeamDefaults>) => send({ type: "buddies.team", team: { ...defaults, ...change } });
  return (
    <>
      <SettingsPageHeader title="Agents">
        Your buddies, which agents can reach each other, and how teams run.
      </SettingsPageHeader>
      <SettingsGroup title="Your buddies" description="Change a buddy on its page in Buddies." bare>
        {buddies.length === 0 ? (
          <p className="settings-empty">No buddies yet. Open Buddies to start a team.</p>
        ) : (
          <ul className="settings-buddies">
            {buddies.map((buddy) => {
              const title = buddy.title?.trim();
              const meta =
                buddy.role === "primary"
                  ? "Leads teams"
                  : title && title.toLowerCase() !== buddy.name.trim().toLowerCase()
                    ? title
                    : undefined;
              return (
                <li key={buddy.buddyId} className="settings-buddy">
                  <BuddyAvatar buddy={buddy.color} look={lookOf(buddy)} image={buddy.image} size={22} />
                  <span className="settings-buddy-name">{buddy.name}</span>
                  {meta ? <span className="settings-buddy-meta">{meta}</span> : null}
                </li>
              );
            })}
          </ul>
        )}
      </SettingsGroup>
      <AgentMessagesSection embedded />
      <SettingsGroup title="Jobs">
        <SettingsRow
          label="Job budget"
          description="Stop a job when its reported cost reaches this amount. Keep going gives it the same amount again."
        >
          <Select
            label="Job budget"
            value={String(jobs?.budgetUsd ?? 0)}
            options={BUDGETS}
            onChange={(value) => void send({ type: "buddies.jobs.set", budgetUsd: Number(value) })}
          />
        </SettingsRow>
        <SettingsRow
          label="Keep the computer awake during jobs"
          description="The screen can still turn off. Closing a laptop's lid can still put it to sleep."
        >
          <Switch
            label="Keep the computer awake during jobs"
            compact
            checked={jobs?.keepAwake !== false}
            onChange={(keepAwake) => void send({ type: "buddies.jobs.set", keepAwake })}
          />
        </SettingsRow>
      </SettingsGroup>
      <SavedSecretsGroup projects={projection?.projects ?? []} />
      <SettingsGroup title="Team defaults">
        <SettingsRow
          label="Delegation"
          description="Solo blocks new sub-agents. Auto lets the agent delegate. Team sends your next chat prompt to a lead for planning."
        >
          <Segmented<"solo" | "auto" | "team">
            label="Delegation"
            value={defaults.mode ?? "auto"}
            options={[
              { value: "solo", label: "Solo" },
              { value: "auto", label: "Auto" },
              { value: "team", label: "Team" },
            ]}
            onChange={(mode) => void save({ mode })}
          />
        </SettingsRow>
        <SettingsRow
          label="Delegation depth"
          description="One level lets your agent start helpers, but prevents those helpers from starting more."
        >
          <Select
            label="Delegation depth"
            value={String(defaults.maxDepth ?? 2)}
            options={[1, 2, 3, 4, 5].map((n) => ({ label: String(n), value: String(n) }))}
            onChange={(value) => void save({ maxDepth: Number(value) })}
          />
        </SettingsRow>
        <SettingsRow
          label="Model retries"
          description="How often an automatic job can switch models after a failure or usage limit."
        >
          <Select
            label="Model retries"
            value={String(defaults.retries ?? 2)}
            options={ROUNDS.map((n) => ({ label: String(n), value: String(n) }))}
            onChange={(value) => void save({ retries: Number(value) })}
          />
        </SettingsRow>
        <SettingsRow
          label="Team budget"
          description="Pause new jobs when reported costs reach this amount per team. Running jobs can exceed it."
        >
          <Select
            label="Team budget"
            value={String(defaults.budgetUsd ?? 0)}
            options={BUDGETS}
            onChange={(value) => void save({ budgetUsd: Number(value) || undefined })}
          />
        </SettingsRow>
        <SettingsRow
          label="New plans"
          description={
            defaults.autoStart
              ? "The plan starts as soon as the lead writes it."
              : "You check the lead's plan and press Go before any work starts."
          }
        >
          <Segmented<"review" | "auto">
            label="New plans"
            value={defaults.autoStart ? "auto" : "review"}
            options={[
              { value: "review", label: "Check first" },
              { value: "auto", label: "Start at once" },
            ]}
            onChange={(value) => void save({ autoStart: value === "auto" })}
          />
        </SettingsRow>
        <SettingsRow
          label="Jobs at once"
          description="How many of one team's tasks run at the same time."
          htmlFor={`${ids}-parallel`}
        >
          <Select<string>
            id={`${ids}-parallel`}
            label="Jobs at once"
            value={String(defaults.maxParallel)}
            options={PARALLEL.map((count) => ({ value: String(count), label: String(count) }))}
            onChange={(value) => void save({ maxParallel: Number(value) })}
          />
        </SettingsRow>
        <SettingsRow
          label="Review rounds"
          description={
            defaults.reviewRounds === 0
              ? "Tasks are merged without a review."
              : "Another buddy reviews each task. Notes go back to the buddy that did it, up to this many times."
          }
          htmlFor={`${ids}-rounds`}
        >
          <Select<string>
            id={`${ids}-rounds`}
            label="Review rounds"
            value={String(defaults.reviewRounds)}
            options={ROUNDS.map((count) => ({ value: String(count), label: count === 0 ? "None" : String(count) }))}
            onChange={(value) => void save({ reviewRounds: Number(value) })}
          />
        </SettingsRow>
      </SettingsGroup>
      {problem ? (
        <p className="inline-error" role="alert">
          <Icon name="alert" size={13} />
          {problem}
        </p>
      ) : null}
    </>
  );
}
