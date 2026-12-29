import { combinePrompts } from "@zli-v2/client-runtime";
import { MAX_PHONE_PROMPTS, PhonePrompt, ProjectConfigResult, type ProjectId } from "@zli-v2/contracts";

import { type Dispatch, pluginContributions, refreshPluginContributions } from "../plugins/plugins.js";
import { makeCommandId } from "../runtime/commandId.js";
import { personalPrompts } from "./prompts.js";

/** All the prompts of one answer together, so it stays well inside one frame to the phone. */
const MAX_ANSWER_CHARS = 1_000_000;

/** The prompts a phone's "/" list shows: the project's shared ones, this window's own, and those of plugins. */
export async function phonePrompts(dispatch: Dispatch, projectId?: ProjectId): Promise<PhonePrompt[]> {
  const [shared] = await Promise.all([
    projectId ? sharedPrompts(dispatch, projectId) : [],
    refreshPluginContributions(dispatch),
  ]);
  const listed: PhonePrompt[] = [];
  let size = 0;
  for (const prompt of combinePrompts(shared, personalPrompts(), pluginContributions().prompts)) {
    const parsed = PhonePrompt.safeParse(prompt);
    if (!parsed.success || size + parsed.data.prompt.length > MAX_ANSWER_CHARS) continue;
    size += parsed.data.prompt.length;
    listed.push(parsed.data);
    if (listed.length === MAX_PHONE_PROMPTS) break;
  }
  return listed;
}

async function sharedPrompts(dispatch: Dispatch, projectId: ProjectId) {
  const response = await dispatch({
    protocolVersion: 1,
    commandId: makeCommandId(),
    command: { type: "project.config", projectId },
  }).catch(() => undefined);
  const config = ProjectConfigResult.safeParse(response?.accepted ? response.result : undefined);
  return config.success && config.data.status === "valid" ? (config.data.config.prompts ?? []) : [];
}
