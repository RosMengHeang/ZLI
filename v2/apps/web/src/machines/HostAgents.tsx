import type { ProviderDiscovery, RuntimeProjection } from "@zli-v2/contracts";

import { useState } from "react";

import { type AgentStatus, agentStatus } from "../agent/agentStatus.js";
import { InstallAgentButton, SignInAgentButton } from "../agent/InstallAgent.js";
import { isSelectableProvider, listedDiscoveries } from "../agent/providers.js";
import { useRuntimeSelector } from "../runtime/RuntimeProvider.js";
import { SettingsGroup, SettingsSkeleton } from "../settings/SettingsLayout.js";
import type { BadgeTone } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import { StateText } from "../ui/StateText.js";
import "../forges/forges.css";

const SHORT_LIST = 5;

const selectProviders = (projection: RuntimeProjection | undefined) => projection?.providers;

/**
 * Settings → Machines while a host is shown: every agent ZLI supports, whether the host has it, and whether it is
 * signed in there. Install and sign-in run in a terminal on the host, so the sign-in is saved on the host and
 * nothing from this computer is copied to it.
 */
export function HostAgents({
  label,
  shortFirst = false,
}: {
  label: string;
  /** Leads with the agents that are ready or nearly so, folds the rest away, and drops the Settings card. */
  shortFirst?: boolean;
}) {
  const listed = listedDiscoveries(useRuntimeSelector(selectProviders));
  const [all, setAll] = useState(false);
  const folded = shortFirst && !all && listed.length > SHORT_LIST + 1;
  const providers = shortFirst
    ? [...listed].sort((a, b) => nearReady(a) - nearReady(b)).slice(0, folded ? SHORT_LIST : undefined)
    : listed;
  const title = `Agents on ${label}`;
  const list = (
    <>
      {providers.length === 0 ? (
        <SettingsSkeleton label="Checking which agents the host has" surface="list" count={3} icon />
      ) : (
        <ul className="forge-list" aria-label={title}>
          {providers.map((entry) => (
            <HostAgentRow key={entry.provider} entry={entry} />
          ))}
        </ul>
      )}
      {folded ? (
        <Button size="sm" variant="ghost" onClick={() => setAll(true)}>
          Show all {listed.length} agents
        </Button>
      ) : null}
      <p className="forge-footnote">
        Install and Sign in open a terminal on the host. Sign-ins made there stay on the host. A new sandbox also gets
        the sign-ins saved under New sandboxes in Settings.
      </p>
    </>
  );
  return shortFirst ? (
    <section className="setup-section" aria-label={title}>
      <h3 className="setup-heading">{title}</h3>
      {list}
    </section>
  ) : (
    <SettingsGroup title={title} bare>
      {list}
    </SettingsGroup>
  );
}

/** Whether an agent on the host can take a message now. */
export function canChat(entry: ProviderDiscovery): boolean {
  return ["subscription", "api-key", "unknown"].includes(agentStatus(entry).kind);
}

function nearReady(entry: ProviderDiscovery): number {
  return canChat(entry) ? 0 : agentStatus(entry).kind === "missing" ? 2 : 1;
}

function HostAgentRow({ entry }: { entry: ProviderDiscovery }) {
  const status = agentStatus(entry);
  const provider = isSelectableProvider(entry.provider) ? entry.provider : undefined;
  const state = agentState(status);
  return (
    <li className="forge-row">
      <div className="forge-copy">
        <div className="forge-title">
          <span className="forge-name">{entry.displayName}</span>
        </div>
        {state.detail ? <p className="forge-detail">{state.detail}</p> : null}
      </div>
      <div className="forge-side">
        <StateText tone={state.tone}>{state.text}</StateText>
        {provider && status.kind === "missing" ? (
          <InstallAgentButton provider={provider} name={entry.displayName} />
        ) : null}
        {provider && status.kind === "signed-out" ? <SignInAgentButton provider={provider} /> : null}
      </div>
    </li>
  );
}

function agentState(status: AgentStatus): { text: string; tone: BadgeTone; detail?: string } {
  switch (status.kind) {
    case "missing":
      return { text: "Not installed", tone: "quiet" };
    case "signed-out":
      return { text: "Not signed in", tone: "warning" };
    case "no-plan":
      return { text: "No plan", tone: "warning" };
    case "subscription": {
      const who = [status.email, status.plan].filter(Boolean).join(" · ");
      return { text: "Signed in", tone: "success", ...(who ? { detail: who } : {}) };
    }
    case "api-key":
      return { text: "API key", tone: "success" };
    case "unknown":
      return { text: "Installed", tone: "neutral", detail: "Its sign-in is kept where ZLI cannot read it." };
    default:
      return { text: "Checking", tone: "quiet" };
  }
}
