import { authoredText } from "@zli-v2/client-runtime";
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

type Asked = {
  provider?: string | undefined;
  model?: string | undefined;
  account?: string | undefined;
  /** `model` is the id the person picked, so no other id may stand in for it. */
  exactModel?: boolean;
};
type Providers = RuntimeProjection["providers"];
type Placed = PickedModel & Required<Pick<PickedModel, "place">>;

/** The agent id behind a name the person sees, such as "Claude Code". Anything else comes back as it was. */
export function providerNamed(providers: Providers, name: unknown): unknown {
  if (typeof name !== "string") return name;
  const key = name.trim().toLowerCase();
  const found = providers?.find((entry) => [entry.provider, entry.displayName].some((n) => n.toLowerCase() === key));
  return found?.provider ?? name;
}

/**
 * What the person wrote in a chat, newest first, without what they attached: a quote or a log can hold names nobody
 * picked. Messages from other agents have their own role.
 */
export function personMessages(state: RuntimeProjection, threadId: string): string[] {
  return (state.messages ?? [])
    .filter((message) => message.threadId === threadId && message.role === "user")
    .map((message) => authoredText(message.text))
    .reverse();
}

export const namesAPlace = (text: string) => text.includes("@") && text.includes(ROUTE_MARK);

const isPlaced = (pick: PickedModel): pick is Placed => pick.place !== undefined;
const texts = (picks: readonly PickedModel[]) => picks.map((pick) => pick.text).join(" and ");
const howTo = (picks: readonly PickedModel[]) => picks.map(startArguments).join(", or ");

/**
 * Holds a start to the agent and account the person picked for its model with "@". A pick in the person's latest
 * message fills in what the caller left out, and going against it is refused. Later words can change an older pick,
 * and only the caller can read them, so an older one is never filled in: the caller has to say where to run.
 */
export function withPersonsPick<T extends Asked>(
  asked: T,
  messages: readonly string[],
  providers: Providers,
  accounts: readonly Account[],
): T {
  const { model } = asked;
  if (model === undefined) {
    const picks = pickedModels(messages[0] ?? "", providers, accounts).filter(isPlaced);
    // Another agent is another job.
    const here = picks.filter(({ place }) => asked.provider === undefined || place.provider === asked.provider);
    if (here.length === 0) return asked;
    throw new BrowserControlError(
      `The person picked ${texts(here)}. If this job is for that model, start it again with ${howTo(here)}. If it is another job, pass the model it should run.`,
    );
  }

  for (const [age, text] of messages.entries()) {
    const named = forModel(pickedModels(text, providers, accounts), asked, model, providers);
    if (named.length === 0) continue;
    const picks = named.filter(isPlaced);
    // Named without a place, the model may run anywhere.
    if (picks.length === 0) return asked;
    const matches = matching(picks, asked);
    if (age > 0) {
      const saysWhere = asked.provider !== undefined && (asked.account !== undefined || matches.length === 0);
      if (saysWhere) return matches.some(({ place }) => place.model === model) ? { ...asked, exactModel: true } : asked;
      throw new BrowserControlError(
        `Earlier the person picked ${texts(picks)}. If they still want that, start it again with ${howTo(picks)}. If they changed their mind, pass the provider and account they want now.`,
      );
    }
    const [only, ...others] = matches;
    if (only && others.length === 0) return filled(asked, only);
    if (only)
      throw new BrowserControlError(
        `The person picked more than one place for ${only.label}. Start one agent for each, with ${howTo(picks)}.`,
      );
    if (picks.length < named.length) return asked;
    throw new BrowserControlError(
      `The person picked ${texts(picks)}, so that model cannot run anywhere else. Start it again with ${howTo(picks)}. If that does not work, tell the person instead of using another agent or account.`,
      409,
    );
  }
  return asked;
}

/** The picks a start of `model` is about. An agent can list one name under several ids, so an exact id decides first. */
function forModel(picks: readonly PickedModel[], asked: Asked, model: string, providers: Providers): PickedModel[] {
  const named = picks.filter((pick) => isModel(model, pick, providers));
  const exact = named.some(({ place }) => place?.provider === asked.provider && place?.model === model);
  return exact ? named.filter(({ place }) => !place || place.model === model) : named;
}

/** Whether `asked` is this model by its name or by the id any agent gives it. */
function isModel(asked: string, { label, place }: PickedModel, providers: Providers): boolean {
  const key = asked.trim().toLowerCase();
  const wanted = modelNameKey(label);
  if (modelNameKey(asked) === wanted || place?.model.toLowerCase() === key) return true;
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
  const byId = here.filter(({ place }) => place.account.id.toLowerCase() === key);
  if (byId.length > 0) return byId;
  const exact = here.filter(({ place }) => place.account.label.toLowerCase() === key);
  return exact.length > 0 ? exact : here.filter(({ place }) => place.account.label.toLowerCase().includes(key));
}

function filled<T extends Asked>(asked: T, { text, place }: Placed): T {
  if (place.account.removed)
    throw new BrowserControlError(
      `The person picked ${text}, but that account was removed from ZLI. Tell them to pick again.`,
      409,
    );
  return { ...asked, provider: place.provider, model: place.model, account: place.account.id, exactModel: true };
}
