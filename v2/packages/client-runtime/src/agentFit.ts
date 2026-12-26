import type { AgentLogin, AgentRunProblem, MoveAccount, ProviderDiscovery, ReasoningEffort } from "@zli-v2/contracts";

/** The agent a chat runs now, compared with what another machine has. */
export type WantedAgent = {
  provider: string;
  model?: string | undefined;
  reasoningEffort?: ReasoningEffort | undefined;
};

export type AgentFit =
  /** It can run there. `effortDropped` is a level that machine does not offer, so its default is used. */
  | { kind: "ready"; loginUnknown: boolean; effortDropped?: ReasoningEffort }
  | { kind: "missing" }
  | { kind: "signed-out" }
  | { kind: "no-plan"; message: string }
  | { kind: "model-missing"; model: string };

type Found = Extract<ProviderDiscovery, { status: "found" }>;

const foundAgent = (providers: readonly ProviderDiscovery[], provider: string): Found | undefined =>
  providers.find((entry): entry is Found => entry.provider === provider && entry.status === "found");

/** Whether an agent can start at all on a machine, before its model is looked at. */
function startProblem(entry: Found | undefined): Exclude<AgentFit, { kind: "ready" | "model-missing" }> | undefined {
  if (!entry) return { kind: "missing" };
  const problem: AgentRunProblem | undefined = entry.problem;
  if (entry.login?.status === "signed-out" || problem?.kind === "signed-out") return { kind: "signed-out" };
  if (problem?.kind === "no-plan") return { kind: "no-plan", message: problem.message };
  return undefined;
}

export function agentFit(wanted: WantedAgent, providers: readonly ProviderDiscovery[]): AgentFit {
  const entry = foundAgent(providers, wanted.provider);
  const problem = startProblem(entry);
  if (problem || !entry) return problem ?? { kind: "missing" };
  // An agent that lists no models did not say, so its own start decides.
  const model = wanted.model ? entry.models?.find((option) => option.id === wanted.model) : undefined;
  if (wanted.model && entry.models && entry.models.length > 0 && !model)
    return { kind: "model-missing", model: wanted.model };
  const efforts = model?.reasoningEfforts ?? entry.reasoningEfforts;
  const effort = wanted.reasoningEffort;
  return {
    kind: "ready",
    loginUnknown: entry.login === undefined,
    ...(effort && efforts && !efforts.includes(effort) ? { effortDropped: effort } : {}),
  };
}

/** Whether an agent is signed in as the same person on two machines. */
export type AccountMatch =
  /** `accountId` is the login to start it with there. Absent when only its default login is known. */
  | { kind: "same"; email: string; accountId?: string }
  | { kind: "different"; here: string; there: string }
  /** One of the two sides did not say who is signed in, as with an API key. */
  | { kind: "unknown" };

/** Only an email both sides report proves it is the same account; anything less is left to the person. */
export function accountMatch(
  provider: string,
  here: AgentLogin | undefined,
  there: { accounts?: readonly MoveAccount[] | undefined; providers: readonly ProviderDiscovery[] },
): AccountMatch {
  const email = here?.email;
  if (!email || here.status !== "signed-in") return { kind: "unknown" };
  const wanted = email.toLowerCase();
  // Its default login first, so a machine with the same login twice keeps the one it would use anyway.
  const accounts = [...(there.accounts ?? [])].sort((left, right) => Number(right.default) - Number(left.default));
  const match = accounts.find((account) => account.email?.toLowerCase() === wanted);
  if (match) return { kind: "same", email, accountId: match.accountId };
  const login = foundAgent(there.providers, provider)?.login;
  // An older ZLI lists no logins, so the one its agent reports is all there is to compare.
  if (!there.accounts && login?.email?.toLowerCase() === wanted) return { kind: "same", email };
  const other = accounts.find((account) => account.email)?.email ?? login?.email;
  return other ? { kind: "different", here: email, there: other } : { kind: "unknown" };
}

/** The agents that could start on a machine now, in the order that machine lists them. */
export function readyAgents(providers: readonly ProviderDiscovery[]): Found[] {
  return providers.filter((entry): entry is Found => entry.status === "found" && !startProblem(entry));
}
