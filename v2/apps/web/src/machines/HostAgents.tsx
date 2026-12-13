import type { ProviderDiscovery, RuntimeProjection } from "@zli-v2/contracts";

import { type AgentStatus, agentStatus } from "../agent/agentStatus.js";
import { InstallAgentButton, SignInAgentButton } from "../agent/InstallAgent.js";
import { isSelectableProvider, listedDiscoveries } from "../agent/providers.js";
import { useRuntimeSelector } from "../runtime/RuntimeProvider.js";
import { SettingsGroup } from "../settings/SettingsLayout.js";
import { Badge, type BadgeTone } from "../ui/Badge.js";

const selectProviders = (projection: RuntimeProjection | undefined) => projection?.providers;

/**
 * Settings → Machines while a host is shown: every agent ZLI supports, whether the host has it, and whether it is
 * signed in there. Install and sign-in run in a terminal on the host, so the sign-in is saved on the host and
 * nothing from this computer is copied to it.
 */
export function HostAgents({ label }: { label: string }) {
  const providers = listedDiscoveries(useRuntimeSelector(selectProviders));
  return (
    <SettingsGroup title={`Agents on ${label}`} bare>
      {providers.length === 0 ? (
        <p className="loading-line">
          <span className="spinner" aria-hidden="true" />
          Checking which agents the host has
        </p>
      ) : (
        <ul className="forge-list" aria-label={`Agents on ${label}`}>
          {providers.map((entry) => (
            <HostAgentRow key={entry.provider} entry={entry} />
          ))}
        </ul>
      )}
      <p className="forge-footnote">
        Install and Sign in open a terminal on the host. Sign-ins are saved on the host and never copied from this
        computer.
      </p>
    </SettingsGroup>
  );
}

function HostAgentRow({ entry }: { entry: ProviderDiscovery }) {
  const status = agentStatus(entry);
  const provider = isSelectableProvider(entry.provider) ? entry.provider : undefined;
  const badge = statusBadge(status);
  return (
    <li className="forge-row">
      <div className="forge-copy">
        <div className="forge-title">
          <span className="forge-name">{entry.displayName}</span>
        </div>
        {badge.detail ? <p className="forge-detail">{badge.detail}</p> : null}
      </div>
      <div className="forge-side">
        <Badge tone={badge.tone} dot>
          {badge.text}
        </Badge>
        {provider && status.kind === "missing" ? (
          <InstallAgentButton provider={provider} name={entry.displayName} />
        ) : null}
        {provider && status.kind === "signed-out" ? <SignInAgentButton provider={provider} /> : null}
      </div>
    </li>
  );
}

function statusBadge(status: AgentStatus): { text: string; tone: BadgeTone; detail?: string } {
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
