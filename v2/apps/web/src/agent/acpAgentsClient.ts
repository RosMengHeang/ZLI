import {
  AcpRegistryListResult,
  type CustomAcpAgentDraft,
  type DynamicAcpProviderId,
  type ProviderDiscovery,
  ProviderDiscoveryList,
  type RpcResponse,
  SavedAcpAgent,
} from "@zli-v2/contracts";
import * as z from "zod";

import { makeCommandId } from "../runtime/commandId.js";

export type Dispatch = (request: unknown) => Promise<RpcResponse | undefined>;

const SavedAcpAgentsListResult = z.object({
  agents: z.array(SavedAcpAgent),
});

const AcpAgentSaveResult = z.object({
  agent: SavedAcpAgent,
  providers: ProviderDiscoveryList,
});

const AcpAgentRemoveResult = z.object({
  ok: z.boolean().optional(),
  removed: z.boolean().optional(),
  providers: ProviderDiscoveryList,
});

async function send<T>(
  dispatch: Dispatch,
  command: Record<string, unknown>,
  schema: z.ZodType<T>,
  fallbackError: string,
): Promise<T> {
  const response = await dispatch({ protocolVersion: 1, commandId: makeCommandId(), command });
  if (!response) throw new Error("ZLI is not connected to its runtime.");
  if (!response.accepted) throw new Error(response.error.message || fallbackError);
  const parsed = schema.safeParse(response.result);
  if (!parsed.success) throw new Error("The runtime sent an unexpected reply. Try again.");
  return parsed.data;
}

export function listAcpRegistry(dispatch: Dispatch, refresh?: boolean): Promise<AcpRegistryListResult> {
  return send(
    dispatch,
    { type: "acp.registry.list", ...(refresh ? { refresh: true } : {}) },
    AcpRegistryListResult,
    "The ACP registry could not be loaded.",
  );
}

export async function listSavedAcpAgents(dispatch: Dispatch): Promise<SavedAcpAgent[]> {
  const result = await send(
    dispatch,
    { type: "acp.agents.list" },
    SavedAcpAgentsListResult,
    "Saved ACP agents could not be loaded.",
  );
  return result.agents;
}

export function addRegistryAcpAgent(
  dispatch: Dispatch,
  registryId: string,
): Promise<{ agent: SavedAcpAgent; providers: ProviderDiscovery[] }> {
  return send(
    dispatch,
    { type: "acp.agents.addRegistry", registryId },
    AcpAgentSaveResult,
    "The ACP agent could not be added.",
  );
}

export function saveCustomAcpAgent(
  dispatch: Dispatch,
  agent: CustomAcpAgentDraft,
): Promise<{ agent: SavedAcpAgent; providers: ProviderDiscovery[] }> {
  return send(
    dispatch,
    { type: "acp.agents.saveCustom", agent },
    AcpAgentSaveResult,
    "The custom ACP agent could not be saved.",
  );
}

export async function removeAcpAgent(
  dispatch: Dispatch,
  id: DynamicAcpProviderId,
): Promise<{ ok: true; providers: ProviderDiscovery[] }> {
  const result = await send(
    dispatch,
    { type: "acp.agents.remove", id },
    AcpAgentRemoveResult,
    "The ACP agent could not be removed.",
  );
  return { ok: true, providers: result.providers };
}
