import {
  type Account,
  modelNameKey,
  type PickedModel,
  pickedModels,
  ROUTE_MARK,
  type RuntimeProjection,
  startArguments,
} from "@zli-v2/contracts";

import { BrowserControlError } from "../browser/BrowserControlActions.js";

type Asked = { provider?: string | undefined; model?: string | undefined; account?: string | undefined };
type Providers = RuntimeProjection["providers"];
type Placed = PickedModel & Required<Pick<PickedModel, "place">>;

/** The agent id behind a name the person sees, such as "Claude Code". Anything else comes back as it was. */
export function providerNamed(providers: Providers, name: unknown): unknown {
  if (typeof name !== "string") return name;
  const key = name.trim().toLowerCase();
  const found = providers?.find((entry) => [entry.provider, entry.displayName].some((n) => n.toLowerCase() === key));
  return found?.provider ?? name;
}

/** What the person wrote in a chat, newest first. Messages from other agents have their own role. */
export function personMessages(state: RuntimeProjection, threadId: string): string[] {
  return (state.messages ?? [])
    .filter((message) => message.threadId === threadId && message.role === "user")
    .map((message) => message.text)
    .reverse();
}

export const namesAPlace = (text: string) => text.includes("@") && text.includes(ROUTE_MARK);

const isPlaced = (pick: PickedModel): pick is Placed => pick.place !== undefined;
const texts = (picks: readonly PickedModel[]) => picks.map((pick) => pick.text).join(" and ");
const howTo = (picks: readonly PickedModel[]) => picks.map(startArguments).join(", or ");

/**
 * Holds a start to the agent and account the person picked for its model with "@". What the caller left out is filled
 * in from the newest message that names the model. Going against a pick is refused only while it is in the person's
 * latest message, because later words can change their mind.
 */
export function withPersonsPick<T extends Asked>(
  asked: T,
  messages: readonly string[],
  providers: Providers,
  accounts: readonly Account[],
): T {
  const model = asked.model;
  if (model === undefined) {
    const picks = pickedModels(messages[0] ?? "", providers, accounts).filter(isPlaced);
    if (picks.length === 0) return asked;
    const [only, ...others] = asked.provider === undefined ? [] : matching(picks, asked);
    if (only && others.length === 0) return filled(asked, only);
    throw new BrowserControlError(
      `The person picked ${texts(picks)}. If this job is for that model, start it again with ${howTo(picks)}. If it is another job, pass the model it should run.`,
    );
  }

  for (const [age, text] of messages.entries()) {
    const named = pickedModels(text, providers, accounts).filter((pick) => isModel(model, pick.label, providers));
    if (named.length === 0) continue;
    const picks = named.filter(isPlaced);
    // Named once without a place, the model may run anywhere.
    if (picks.length < named.length) return asked;
    const [only, ...others] = matching(picks, asked);
    if (only && others.length === 0) return filled(asked, only);
    if (only)
      throw new BrowserControlError(
        `The person picked more than one place for ${only.label}. Start one agent for each, with ${howTo(picks)}.`,
      );
    if (age > 0) return asked;
    throw new BrowserControlError(
      `The person picked ${texts(picks)}, so that model cannot run anywhere else. Start it again with ${howTo(picks)}. If that does not work, tell the person instead of using another agent or account.`,
      409,
    );
  }
  return asked;
}

/** Whether `asked` is this model by its name or by the id any agent gives it. */
function isModel(asked: string, label: string, providers: Providers): boolean {
  const key = asked.trim().toLowerCase();
  const wanted = modelNameKey(label);
  if (modelNameKey(asked) === wanted) return true;
  return (providers ?? []).some(
    (entry) =>
      entry.status === "found" &&
      entry.models?.some((option) => modelNameKey(option.label) === wanted && option.id.toLowerCase() === key),
  );
}

function matching(picks: readonly Placed[], asked: Asked): Placed[] {
  const here = picks.filter(({ place }) => asked.provider === undefined || place.provider === asked.provider);
  const key = asked.account?.trim().toLowerCase();
  if (key === undefined) return here;
  const exact = here.filter(
    ({ place: { account } }) => !account || [account.id, account.label].some((name) => name.toLowerCase() === key),
  );
  return exact.length > 0 ? exact : here.filter(({ place }) => place.account?.label.toLowerCase().includes(key));
}

function filled<T extends Asked>(asked: T, { place }: Placed): T {
  return {
    ...asked,
    provider: place.provider,
    model: place.model,
    ...(place.account ? { account: place.account.id } : {}),
  };
}
