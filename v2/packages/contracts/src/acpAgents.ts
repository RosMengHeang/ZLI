import * as z from "zod";

import { BuiltInProviderKind, DynamicAcpProviderId } from "./provider.js";

export const ACP_REGISTRY_URL = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";

export const AcpNpxDistribution = z.object({
  package: z.string().min(1),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
});
export type AcpNpxDistribution = z.infer<typeof AcpNpxDistribution>;

export const AcpUvxDistribution = z.object({
  package: z.string().min(1),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
});
export type AcpUvxDistribution = z.infer<typeof AcpUvxDistribution>;

export const AcpBinaryTarget = z.object({
  archive: z.string().min(1),
  cmd: z.string().min(1),
  args: z.array(z.string()).optional(),
  sha256: z.string().min(1).optional(),
  env: z.record(z.string(), z.string()).optional(),
});
export type AcpBinaryTarget = z.infer<typeof AcpBinaryTarget>;

export const AcpRegistryDistribution = z.object({
  npx: AcpNpxDistribution.optional(),
  uvx: AcpUvxDistribution.optional(),
  binary: z.record(z.string(), AcpBinaryTarget).optional(),
});
export type AcpRegistryDistribution = z.infer<typeof AcpRegistryDistribution>;

export const AcpRegistryAgent = z.object({
  id: z.string().min(1).max(100),
  name: z.string().min(1).max(120),
  version: z.string().max(80).optional(),
  description: z.string().max(600).optional(),
  repository: z.string().max(500).optional(),
  website: z.string().max(500).optional(),
  authors: z.array(z.string()).optional(),
  license: z.string().max(100).optional(),
  icon: z.string().max(1_000).optional(),
  distribution: AcpRegistryDistribution,
  /** Set when this registry entry corresponds to one of ZLI's built-in providers. */
  builtInProvider: BuiltInProviderKind.optional(),
});
export type AcpRegistryAgent = z.infer<typeof AcpRegistryAgent>;

export const AcpRegistryListResult = z.object({
  agents: z.array(AcpRegistryAgent),
  fetchedAt: z.string().datetime({ offset: true }).optional(),
  fromCache: z.boolean().optional(),
  error: z.string().optional(),
});
export type AcpRegistryListResult = z.infer<typeof AcpRegistryListResult>;

export const SavedAcpAgent = z.object({
  id: DynamicAcpProviderId,
  source: z.enum(["registry", "custom"]),
  registryId: z.string().min(1).max(100).optional(),
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(400).optional(),
  version: z.string().trim().max(80).optional(),
  iconUrl: z.string().min(1).max(1_000).optional(),
  command: z.string().trim().min(1).max(1_000),
  args: z.array(z.string().max(1_000)).max(64),
  env: z.record(z.string().min(1).max(120), z.string().max(4_000)).optional(),
  addedAt: z.string().datetime({ offset: true }),
});
export type SavedAcpAgent = z.infer<typeof SavedAcpAgent>;

export const CustomAcpAgentDraft = z.object({
  id: DynamicAcpProviderId.optional(),
  name: z.string().trim().min(1, "Add a name for this agent.").max(80),
  command: z.string().trim().min(1, "Add the command to run.").max(1_000),
  args: z.array(z.string().max(1_000)).max(64).optional(),
  env: z.record(z.string().min(1).max(120), z.string().max(4_000)).optional(),
  description: z.string().trim().max(400).optional(),
});
export type CustomAcpAgentDraft = z.infer<typeof CustomAcpAgentDraft>;

export const AcpAgentCommand = z.discriminatedUnion("type", [
  z.object({ type: z.literal("acp.registry.list"), refresh: z.boolean().optional() }),
  z.object({ type: z.literal("acp.agents.list") }),
  z.object({ type: z.literal("acp.agents.addRegistry"), registryId: z.string().min(1).max(100) }),
  z.object({ type: z.literal("acp.agents.saveCustom"), agent: CustomAcpAgentDraft }),
  z.object({ type: z.literal("acp.agents.remove"), id: DynamicAcpProviderId }),
]);
export type AcpAgentCommand = z.infer<typeof AcpAgentCommand>;

export const ACP_AGENT_COMMAND_TYPES = [
  "acp.registry.list",
  "acp.agents.list",
  "acp.agents.addRegistry",
  "acp.agents.saveCustom",
  "acp.agents.remove",
] as const;
