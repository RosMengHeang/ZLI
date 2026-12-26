import { type AccountMatch, accountMatch, agentFit, readyAgents } from "@zli-v2/client-runtime";
import type { AgentLogin, MoveAgentChoice, MoveTarget, ProviderDiscovery, ProviderKind } from "@zli-v2/contracts";
import { type ReactNode, useState } from "react";

import { providerDisplayName } from "../../agent/providers.js";
import { permissionText } from "../../chat/permissions.js";
import { Button } from "../../ui/Button.js";
import { FormSection } from "../../ui/Choice.js";
import { Select } from "../../ui/Field.js";
import { ProviderMark } from "../../ui/ProviderMark.js";
import { Problem } from "./moveParts.js";

const DEFAULT_MODEL = "";

type Choice = {
  value: string;
  label: string;
  icon: ReactNode;
  provider: ProviderKind;
  accountId?: string | undefined;
};

/** What both machines said about the agent a chat runs with here. */
export type AgentQuestion = {
  wanted: MoveAgentChoice;
  /** Who it is signed in as where the chat is now. */
  account?: AgentLogin | undefined;
  target: MoveTarget;
  providers: readonly ProviderDiscovery[];
};

const matchOf = ({ wanted, account, target, providers }: AgentQuestion): AccountMatch =>
  accountMatch(wanted.provider, account, { accounts: target.accounts, providers });

/** The agent that goes on without a question: the same one, signed in to the same account. Otherwise the person picks. */
export function settledAgent(question: AgentQuestion): MoveAgentChoice | undefined {
  if (agentFit(question.wanted, question.providers).kind !== "ready") return undefined;
  const match = matchOf(question);
  if (match.kind !== "same") return undefined;
  return { ...question.wanted, ...(match.accountId ? { accountId: match.accountId } : {}) };
}

/** Says which agent goes on when that is settled; asks, with the reason, when it is not. */
export function AgentSection({
  label,
  question,
  agent,
  known,
  memory,
  onMemory,
  onChange,
  onRecheck,
  onOpenThere,
}: {
  label: string;
  question: AgentQuestion;
  agent: MoveAgentChoice | undefined;
  /** Names agents the destination does not have. */
  known: readonly ProviderDiscovery[] | undefined;
  /** Whether the agent takes along what it remembers. Absent when there is no chat to remember yet. */
  memory?: boolean | undefined;
  onMemory?: ((memory: boolean) => void) | undefined;
  onChange(agent: MoveAgentChoice): void;
  onRecheck(): void;
  onOpenThere(): void;
}) {
  const { wanted, target, providers } = question;
  const [changing, setChanging] = useState(false);
  const nameOf = (provider: string) => {
    const there = providerDisplayName(provider, providers);
    return there === provider ? providerDisplayName(provider, known) : there;
  };
  const wantedName = nameOf(wanted.provider);
  const wantedFit = agentFit(wanted, providers);
  const match = matchOf(question);
  const settled = settledAgent(question);
  const fit = agent ? agentFit(agent, providers) : undefined;
  const ready = readyAgents(providers);
  const goesOn = agent && fit?.kind === "ready" ? agent : undefined;
  const remembers = memory !== undefined && goesOn?.provider === wanted.provider;

  if (settled && !changing)
    return (
      <FormSection label={`Agent on ${label}`}>
        <div className="move-settled">
          <ProviderMark provider={wanted.provider} size={16} />
          <span className="move-settled-copy">
            {wantedName} goes on with the same account, {match.kind === "same" ? match.email : ""}.
          </span>
          <Button size="sm" variant="ghost" onClick={() => setChanging(true)}>
            Change
          </Button>
        </div>
        <GoesOn
          name={wantedName}
          agent={settled}
          fit={wantedFit}
          sameAccount
          remembers={remembers ? memory : undefined}
        />
        {remembers ? <Memory memory={memory} onMemory={onMemory} /> : null}
      </FormSection>
    );

  const logins = (target.accounts ?? []).length > 1 ? (target.accounts ?? []) : [];
  const choices = ready.flatMap((entry): Choice[] => {
    const icon = <ProviderMark provider={entry.provider} size={14} iconUrl={entry.iconUrl} />;
    if (entry.provider !== wanted.provider || logins.length === 0)
      return [{ value: entry.provider, label: entry.displayName, icon, provider: entry.provider }];
    return logins.map((login) => ({
      value: `${entry.provider}:${login.accountId}`,
      label: `${entry.displayName}, ${login.email ?? login.label}`,
      icon,
      provider: entry.provider,
      accountId: login.accountId,
    }));
  });
  const chosen = choices.find((choice) => choice.provider === agent?.provider && choice.accountId === agent?.accountId);
  const models = ready.find((entry) => entry.provider === agent?.provider)?.models ?? [];
  const pickAgent = (value: string) => {
    const choice = choices.find((entry) => entry.value === value);
    if (!choice) return;
    const login = choice.accountId ? { accountId: choice.accountId } : {};
    onChange(
      choice.provider === wanted.provider && wantedFit.kind === "ready"
        ? { ...wanted, ...login }
        : { provider: choice.provider, permissionMode: wanted.permissionMode, ...login },
    );
  };
  const pickModel = (model: string) => {
    if (!agent) return;
    const { model: _model, ...rest } = agent;
    onChange(model === DEFAULT_MODEL ? rest : { ...rest, model });
  };
  return (
    <FormSection label={`Agent on ${label}`}>
      {wantedFit.kind !== "ready" ? (
        <Problem>
          <span>
            {wantedFit.kind === "missing"
              ? `${wantedName} is not installed on ${label}.`
              : wantedFit.kind === "signed-out"
                ? `${wantedName} is not signed in on ${label}.`
                : wantedFit.kind === "no-plan"
                  ? `${wantedName} could not run there last time: ${wantedFit.message}`
                  : `${wantedName} on ${label} does not offer ${wantedFit.model}. Pick another model.`}
          </span>
          {wantedFit.kind === "missing" || wantedFit.kind === "signed-out" ? (
            <span className="move-problem-actions">
              <Button size="sm" onClick={onOpenThere}>
                {wantedFit.kind === "missing" ? `Install on ${label}` : `Sign in on ${label}`}
              </Button>
              <Button size="sm" variant="ghost" onClick={onRecheck}>
                Check again
              </Button>
            </span>
          ) : null}
        </Problem>
      ) : match.kind === "different" ? (
        <p className="form-section-hint">
          {wantedName} is signed in as {match.there} on {label}, not {match.here}. Pick the agent that goes on.
        </p>
      ) : match.kind === "unknown" ? (
        <p className="form-section-hint">
          ZLI cannot tell whether {wantedName} on {label} uses the same account. Pick the agent that goes on.
        </p>
      ) : null}
      {ready.length === 0 ? (
        <p className="form-section-hint">No agent on {label} is ready. Install one or sign in there first.</p>
      ) : (
        <div className="move-agent">
          <Select
            label="Agent"
            value={chosen?.value ?? ""}
            options={[
              ...(chosen ? [] : [{ value: "", label: "Pick an agent", disabled: true }]),
              ...choices.map(({ value, label: text, icon }) => ({ value, label: text, icon })),
            ]}
            onChange={pickAgent}
          />
          {agent && models.length > 0 ? (
            <Select
              label="Model"
              value={agent.model ?? DEFAULT_MODEL}
              options={[
                { value: DEFAULT_MODEL, label: "Its own default model" },
                ...models.map((model) => ({ value: model.id, label: model.label })),
              ]}
              onChange={pickModel}
            />
          ) : null}
        </div>
      )}
      {goesOn && fit ? (
        <GoesOn
          name={nameOf(goesOn.provider)}
          agent={goesOn}
          fit={fit}
          remembers={memory === undefined ? undefined : remembers && memory}
        />
      ) : null}
      {remembers ? <Memory memory={memory} onMemory={onMemory} /> : null}
    </FormSection>
  );
}

function GoesOn({
  name,
  agent,
  fit,
  sameAccount = false,
  remembers,
}: {
  name: string;
  agent: MoveAgentChoice;
  fit: ReturnType<typeof agentFit>;
  /** Its sign-in there is known, whatever the agent itself reports. */
  sameAccount?: boolean;
  remembers: boolean | undefined;
}) {
  if (fit.kind !== "ready") return null;
  return (
    <p className="form-section-hint">
      {remembers === undefined
        ? ""
        : remembers
          ? `${name} goes on from where it stopped. `
          : `${name} starts a new session and reads this chat. `}
      Its permission stays {permissionText(agent.provider, agent.permissionMode).label}.
      {fit.effortDropped ? ` It has no ${fit.effortDropped} reasoning there, so it uses its default.` : ""}
      {fit.loginUnknown && !sameAccount ? " ZLI could not check its sign-in." : ""}
    </p>
  );
}

function Memory({ memory, onMemory }: { memory: boolean; onMemory: ((memory: boolean) => void) | undefined }) {
  return (
    <label className="move-memory">
      <input type="checkbox" checked={memory} onChange={(event) => onMemory?.(event.target.checked)} />
      <span>
        Send its memory of this chat
        <span className="move-memory-detail">Everything it read and ran here, secrets it saw included.</span>
      </span>
    </label>
  );
}
