import type { RuntimeProjection, ThreadProjection } from "@zli-v2/contracts";

import { providerDisplayName } from "../agent/providers.js";
import { modelOptions } from "../ui/ModelMark.js";

function label(thread: ThreadProjection, providers: RuntimeProjection["providers"], model: string): string {
  const models = providers?.find((entry) => entry.provider === thread.provider);
  const listed = models?.status === "found" ? models.models : undefined;
  return modelOptions(listed, model, thread.provider).find((option) => option.value === model)?.label ?? model;
}

/**
 * The model the chip names. While the agent runs another model on its own, the chip names that one, until the
 * person picks a model again: then it names the pick, which the next message applies.
 */
export function chipModel(
  picked: string | undefined,
  pickedBeforeSwitch: string | undefined,
  served: string | undefined,
): string | undefined {
  return served && picked === pickedBeforeSwitch ? served : picked;
}

/** Says why the chip names another model, when the agent left the chat's model on its own, as Droid does for Droid Core. */
export function servedModelNote(
  thread: ThreadProjection,
  providers: RuntimeProjection["providers"],
  pickedBeforeSwitch: string | undefined,
  picked: string | undefined,
): string | undefined {
  if (!thread.servedModel || picked !== pickedBeforeSwitch || thread.servedModel === picked) return undefined;
  const agent = providerDisplayName(thread.provider, providers);
  const served = label(thread, providers, thread.servedModel);
  const back = picked ? ` It goes back to ${label(thread, providers, picked)} when that usage resets.` : "";
  return `${agent} switched to ${served} on its own, as it does when standard usage runs out.${back}`;
}
