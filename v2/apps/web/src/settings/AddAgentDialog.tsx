import {
  type AcpRegistryAgent,
  type CustomAcpAgentDraft,
  type DynamicAcpProviderId,
  installCommand,
  installPage,
  isBuiltInProvider,
  type ListedProviderKind,
  type ProviderDiscovery,
  type SavedAcpAgent,
} from "@zli-v2/contracts";
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { addRegistryAcpAgent, listAcpRegistry, removeAcpAgent, saveCustomAcpAgent } from "../agent/acpAgentsClient.js";
import { InstallAgentButton } from "../agent/InstallAgent.js";
import { runtimeOnWindows } from "../runtime/machine.js";
import { useRuntime } from "../runtime/RuntimeProvider.js";
import { Badge } from "../ui/Badge.js";
import { Button, IconButton } from "../ui/Button.js";
import { Dialog } from "../ui/Dialog.js";
import { Field } from "../ui/Field.js";
import { Icon } from "../ui/Icon.js";
import { EmptyState, LoadingState } from "../ui/Pane.js";
import { ProviderMark } from "../ui/ProviderMark.js";
import { Segmented, type SegmentedOption } from "../ui/Segmented.js";
import "./addAgent.css";

export type AddAgentTab = "registry" | "builtin" | "custom";

export interface AddAgentDialogProps {
  open?: boolean;
  discovered: readonly ProviderDiscovery[];
  savedAcpAgents: readonly SavedAcpAgent[];
  initialTab?: AddAgentTab | undefined;
  editingCustom?: SavedAcpAgent | undefined;
  onClose(): void;
  onChanged(selectedProvider?: ListedProviderKind): void;
}

const TAB_OPTIONS: readonly SegmentedOption<AddAgentTab>[] = [
  { value: "registry", label: "ACP Registry" },
  { value: "builtin", label: "Built-in CLIs" },
  { value: "custom", label: "Custom ACP" },
];

/** Splits a shell-style argument string, respecting single and double quotes. */
export function parseArgString(raw: string): { args: string[]; error?: string } {
  const args: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | undefined;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw.charAt(i);
    if (quote === "'") {
      if (ch === "'") quote = undefined;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      const next = raw.charAt(i + 1);
      if (ch === "\\" && (next === '"' || next === "\\")) {
        current += next;
        i += 1;
      } else if (ch === '"') {
        quote = undefined;
      } else {
        current += ch;
      }
      continue;
    }
    if (/\s/u.test(ch)) {
      if (inToken) {
        args.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    current += ch;
    inToken = true;
  }

  if (quote) return { args: [], error: `Unclosed ${quote === '"' ? "double" : "single"} quote in arguments.` };
  if (inToken) args.push(current);
  return { args };
}

export function formatArgString(args: readonly string[]): string {
  return args
    .map((arg) => {
      if (arg === "") return '""';
      if (/[\s"'\\]/u.test(arg)) return `"${arg.replace(/([\\"])/gu, "\\$1")}"`;
      return arg;
    })
    .join(" ");
}

export function parseEnvLines(raw: string): { env?: Record<string, string>; error?: string } {
  const env: Record<string, string> = {};
  let count = 0;
  const lines = raw.split(/\r?\n/u);
  for (let i = 0; i < lines.length; i += 1) {
    const line = (lines[i] ?? "").trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) {
      return { error: `Line ${i + 1} in environment variables must use KEY=VALUE format.` };
    }
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1);
    if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/u.test(key)) {
      return { error: `Invalid variable name "${key}" on line ${i + 1}.` };
    }
    env[key] = value;
    count += 1;
  }
  return count > 0 ? { env } : {};
}

export function formatEnvLines(env: Record<string, string> | undefined): string {
  if (!env) return "";
  return Object.entries(env)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
}

type ClientOs = "windows" | "darwin" | "linux";

function detectClientOs(): ClientOs {
  if (runtimeOnWindows()) return "windows";
  const ua = typeof navigator !== "undefined" ? `${navigator.platform} ${navigator.userAgent}`.toLowerCase() : "";
  if (ua.includes("mac")) return "darwin";
  return "linux";
}

function distributionLabel(agent: AcpRegistryAgent, os: ClientOs): string | undefined {
  const binaryKeys = agent.distribution.binary ? Object.keys(agent.distribution.binary) : [];
  if (binaryKeys.some((key) => key.startsWith(`${os}-`))) return "Binary";
  if (agent.distribution.npx) return "npx";
  if (agent.distribution.uvx) return "uvx";
  return undefined;
}

export function AddAgentDialog({
  open = true,
  discovered,
  savedAcpAgents,
  initialTab,
  editingCustom,
  onClose,
  onChanged,
}: AddAgentDialogProps) {
  const { dispatch } = useRuntime();
  const [tab, setTab] = useState<AddAgentTab>(() => (editingCustom ? "custom" : (initialTab ?? "registry")));

  // Registry state
  const [registryAgents, setRegistryAgents] = useState<AcpRegistryAgent[]>([]);
  const [registryLoading, setRegistryLoading] = useState(false);
  const [registryLoaded, setRegistryLoaded] = useState(false);
  const [registryError, setRegistryError] = useState<string>();
  const [registryActionError, setRegistryActionError] = useState<string>();
  const [search, setSearch] = useState("");
  const [busyId, setBusyId] = useState<string>();

  // Built-in CLI copy state
  const [copiedProvider, setCopiedProvider] = useState<string>();
  const copyTimerRef = useRef<number | undefined>(undefined);

  // Custom ACP form state
  const [name, setName] = useState(() => editingCustom?.name ?? "");
  const [command, setCommand] = useState(() => editingCustom?.command ?? "");
  const [argsText, setArgsText] = useState(() => (editingCustom ? formatArgString(editingCustom.args) : ""));
  const [envText, setEnvText] = useState(() => formatEnvLines(editingCustom?.env));
  const [description, setDescription] = useState(() => editingCustom?.description ?? "");
  const [formError, setFormError] = useState<string>();
  const [savingCustom, setSavingCustom] = useState(false);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);

  // Reset tab and custom form whenever the dialog opens or editing target changes.
  useEffect(() => {
    if (!open) return;
    setTab(editingCustom ? "custom" : (initialTab ?? "registry"));
    setName(editingCustom?.name ?? "");
    setCommand(editingCustom?.command ?? "");
    setArgsText(editingCustom ? formatArgString(editingCustom.args) : "");
    setEnvText(formatEnvLines(editingCustom?.env));
    setDescription(editingCustom?.description ?? "");
    setFormError(undefined);
    setRegistryActionError(undefined);
  }, [open, editingCustom, initialTab]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const loadRegistry = useCallback(
    async (refresh = false) => {
      setRegistryLoading(true);
      setRegistryError(undefined);
      try {
        const result = await listAcpRegistry(dispatch, refresh);
        setRegistryAgents(result.agents);
        setRegistryError(result.error);
      } catch (error) {
        setRegistryError(error instanceof Error ? error.message : "Could not load the ACP registry.");
      } finally {
        setRegistryLoaded(true);
        setRegistryLoading(false);
      }
    },
    [dispatch],
  );

  useEffect(() => {
    if (!open || tab !== "registry" || registryLoaded || registryLoading) return;
    void loadRegistry(false);
  }, [open, tab, registryLoaded, registryLoading, loadRegistry]);

  const installedBuiltIns = useMemo(() => {
    const set = new Set<string>();
    for (const item of discovered) {
      if (item.status === "found" && isBuiltInProvider(item.provider)) set.add(item.provider);
    }
    return set;
  }, [discovered]);

  const missingBuiltIns = useMemo(
    () =>
      discovered.filter(
        (item): item is Extract<ProviderDiscovery, { status: "missing" }> =>
          item.status === "missing" && isBuiltInProvider(item.provider),
      ),
    [discovered],
  );

  const savedByRegistryId = useMemo(() => {
    const map = new Map<string, SavedAcpAgent>();
    for (const agent of savedAcpAgents) {
      if (agent.source === "registry" && agent.registryId) map.set(agent.registryId, agent);
    }
    return map;
  }, [savedAcpAgents]);

  const filteredRegistry = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (!query) return registryAgents;
    return registryAgents.filter((agent) => {
      if (agent.name.toLowerCase().includes(query)) return true;
      if (agent.id.toLowerCase().includes(query)) return true;
      if (agent.description?.toLowerCase().includes(query)) return true;
      if (agent.authors?.some((author) => author.toLowerCase().includes(query))) return true;
      return false;
    });
  }, [registryAgents, search]);

  if (!open) return null;

  const platform = runtimeOnWindows() ? "windows" : "posix";
  const clientOs = detectClientOs();

  const handleAddRegistry = async (registryId: string) => {
    setBusyId(registryId);
    setRegistryActionError(undefined);
    try {
      const result = await addRegistryAcpAgent(dispatch, registryId);
      onChanged(result.agent.id);
    } catch (error) {
      setRegistryActionError(error instanceof Error ? error.message : "Could not add this agent.");
    } finally {
      setBusyId(undefined);
    }
  };

  const handleRemoveRegistry = async (id: DynamicAcpProviderId) => {
    setBusyId(id);
    setRegistryActionError(undefined);
    try {
      await removeAcpAgent(dispatch, id);
      onChanged();
    } catch (error) {
      setRegistryActionError(error instanceof Error ? error.message : "Could not remove this agent.");
    } finally {
      setBusyId(undefined);
    }
  };

  const handleCopyCommand = (provider: ListedProviderKind, cmd: string) => {
    void navigator.clipboard?.writeText(cmd).then(
      () => {
        setCopiedProvider(provider);
        if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = window.setTimeout(() => setCopiedProvider(undefined), 1800);
      },
      () => undefined,
    );
  };

  const handleSubmitCustom = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setFormError(undefined);

    const trimmedName = name.trim();
    if (!trimmedName) {
      setFormError("Add a name for this agent.");
      return;
    }
    const trimmedCommand = command.trim();
    if (!trimmedCommand) {
      setFormError("Add the command to run.");
      return;
    }

    const parsedArgs = parseArgString(argsText);
    if (parsedArgs.error) {
      setFormError(parsedArgs.error);
      return;
    }

    const parsedEnv = parseEnvLines(envText);
    if (parsedEnv.error) {
      setFormError(parsedEnv.error);
      return;
    }

    const trimmedDescription = description.trim();
    const draft: CustomAcpAgentDraft = {
      ...(editingCustom ? { id: editingCustom.id } : {}),
      name: trimmedName,
      command: trimmedCommand,
      ...(parsedArgs.args.length > 0 ? { args: parsedArgs.args } : { args: [] }),
      ...(parsedEnv.env ? { env: parsedEnv.env } : {}),
      ...(trimmedDescription ? { description: trimmedDescription } : {}),
    };

    setSavingCustom(true);
    try {
      const result = await saveCustomAcpAgent(dispatch, draft);
      onChanged(result.agent.id);
      onClose();
    } catch (error) {
      setFormError(error instanceof Error ? error.message : "Could not save this agent.");
    } finally {
      setSavingCustom(false);
    }
  };

  const title = editingCustom ? "Edit custom ACP agent" : "Add agent";
  const subtitle = editingCustom
    ? "Update the command, arguments, or environment variables for this ACP agent."
    : "Add an agent from the ACP Registry, install a built-in CLI, or configure a custom ACP command.";

  const initialFocusRef = editingCustom ? nameInputRef : tab === "registry" ? searchInputRef : undefined;

  return (
    <Dialog
      label={title}
      title={title}
      subtitle={subtitle}
      size="lg"
      className="add-agent-dialog"
      stacked
      {...(initialFocusRef ? { initialFocusRef } : {})}
      onClose={onClose}
    >
      {!editingCustom ? (
        <div className="add-agent-tabs">
          <Segmented<AddAgentTab> label="Agent source" value={tab} options={TAB_OPTIONS} onChange={setTab} />
        </div>
      ) : null}

      {tab === "registry" ? (
        <div className="add-agent-body">
          <div className="add-agent-toolbar">
            <div className="add-agent-search">
              <Icon name="search" size={14} className="add-agent-search-icon" />
              <input
                ref={searchInputRef}
                type="search"
                className="input input-sm"
                aria-label="Search ACP registry"
                placeholder="Search ACP registry…"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </div>
            <IconButton
              label="Refresh registry"
              icon="reload"
              size="md"
              disabled={registryLoading}
              onClick={() => void loadRegistry(true)}
            />
          </div>

          {registryError && registryAgents.length > 0 ? (
            <p className="add-agent-notice" role="status">
              {registryError}
            </p>
          ) : null}

          {registryActionError ? (
            <p className="inline-error add-agent-error" role="alert">
              {registryActionError}
            </p>
          ) : null}

          <div className="add-agent-scroll">
            {registryLoading && registryAgents.length === 0 ? (
              <LoadingState label="Loading ACP registry…" />
            ) : registryError && registryAgents.length === 0 ? (
              <EmptyState icon="alert" tone="danger" title="Could not load the ACP registry" detail={registryError}>
                <Button size="sm" onClick={() => void loadRegistry(true)}>
                  Try again
                </Button>
              </EmptyState>
            ) : filteredRegistry.length === 0 ? (
              <EmptyState
                icon="search"
                title={registryAgents.length === 0 ? "No agents in registry" : "No matching agents"}
                detail={
                  registryAgents.length === 0
                    ? "The ACP registry returned no agents."
                    : "Try a different name or keyword."
                }
              />
            ) : (
              <ul className="zli-well add-agent-list">
                {filteredRegistry.map((agent) => {
                  const isBuiltInInstalled = Boolean(
                    agent.builtInProvider && installedBuiltIns.has(agent.builtInProvider),
                  );
                  const saved = savedByRegistryId.get(agent.id);
                  const dist = distributionLabel(agent, clientOs);
                  const markProvider = agent.builtInProvider ?? `acp:${agent.id}`;

                  return (
                    <li key={agent.id} className="zli-block add-agent-row">
                      <span className="add-agent-mark">
                        <ProviderMark provider={markProvider} iconUrl={agent.icon} size={18} />
                      </span>
                      <div className="add-agent-info">
                        <div className="add-agent-title-row">
                          <span className="add-agent-name">{agent.name}</span>
                          {agent.version ? <span className="add-agent-version">{agent.version}</span> : null}
                          {dist ? <span className="add-agent-dist">{dist}</span> : null}
                        </div>
                        {agent.description ? <p className="add-agent-desc">{agent.description}</p> : null}
                      </div>
                      <div className="add-agent-actions">
                        {isBuiltInInstalled ? (
                          <Badge tone="neutral">Built-in</Badge>
                        ) : saved ? (
                          <>
                            <Badge tone="success">Added</Badge>
                            <Button
                              variant="ghost"
                              size="sm"
                              loading={busyId === saved.id}
                              disabled={busyId !== undefined && busyId !== saved.id}
                              onClick={() => void handleRemoveRegistry(saved.id)}
                            >
                              Remove
                            </Button>
                          </>
                        ) : !dist ? (
                          <Badge tone="neutral">Unsupported OS</Badge>
                        ) : (
                          <Button
                            size="sm"
                            loading={busyId === agent.id}
                            disabled={busyId !== undefined && busyId !== agent.id}
                            onClick={() => void handleAddRegistry(agent.id)}
                          >
                            Add
                          </Button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      ) : null}

      {tab === "builtin" ? (
        <div className="add-agent-body">
          <div className="add-agent-scroll">
            {missingBuiltIns.length === 0 ? (
              <EmptyState
                icon="check"
                title="All built-in CLIs are installed"
                detail="Every built-in agent CLI is already available on this machine."
              />
            ) : (
              <ul className="zli-well add-agent-list">
                {missingBuiltIns.map((entry) => {
                  const cmd = installCommand(entry.provider, platform);
                  const page = cmd ? undefined : installPage(entry.provider);
                  const copied = copiedProvider === entry.provider;

                  return (
                    <li key={entry.provider} className="zli-block add-agent-row">
                      <span className="add-agent-mark">
                        <ProviderMark provider={entry.provider} size={18} />
                      </span>
                      <div className="add-agent-info">
                        <div className="add-agent-title-row">
                          <span className="add-agent-name">{entry.displayName}</span>
                        </div>
                        {cmd ? (
                          <p className="add-agent-cmd" title={cmd}>
                            {cmd}
                          </p>
                        ) : page ? (
                          <p className="add-agent-cmd" title={page}>
                            {page}
                          </p>
                        ) : (
                          <p className="add-agent-desc">{entry.status === "missing" ? entry.reason : ""}</p>
                        )}
                      </div>
                      <div className="add-agent-actions">
                        {cmd ? (
                          <IconButton
                            label={copied ? "Copied install command" : "Copy install command"}
                            icon={copied ? "check" : "copy"}
                            size="sm"
                            onClick={() => handleCopyCommand(entry.provider, cmd)}
                          />
                        ) : null}
                        <InstallAgentButton provider={entry.provider} name={entry.displayName} size="sm" />
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      ) : null}

      {tab === "custom" ? (
        <form className="add-agent-form" onSubmit={(event) => void handleSubmitCustom(event)} noValidate>
          <div className="add-agent-form-fields">
            <Field label="Name">
              <input
                ref={nameInputRef}
                type="text"
                className="input"
                placeholder="e.g. My ACP Agent"
                maxLength={80}
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </Field>

            <Field label="Command" hint="Executable on PATH or full path to the binary.">
              <input
                type="text"
                className="input is-mono"
                placeholder="e.g. npx or /usr/local/bin/my-agent"
                maxLength={1000}
                value={command}
                onChange={(event) => setCommand(event.target.value)}
              />
            </Field>

            <Field label="Arguments" hint="Space-separated arguments. Wrap values containing spaces in quotes.">
              <input
                type="text"
                className="input is-mono"
                placeholder="e.g. -y @scope/my-agent --acp"
                value={argsText}
                onChange={(event) => setArgsText(event.target.value)}
              />
            </Field>

            <Field label="Environment variables (optional)" hint="One KEY=VALUE entry per line.">
              <textarea
                className="textarea add-agent-mono"
                rows={3}
                placeholder={"OPENAI_API_KEY=...\nLOG_LEVEL=info"}
                value={envText}
                onChange={(event) => setEnvText(event.target.value)}
              />
            </Field>

            <Field label="Description (optional)">
              <input
                type="text"
                className="input"
                placeholder="Short summary shown in Settings"
                maxLength={400}
                value={description}
                onChange={(event) => setDescription(event.target.value)}
              />
            </Field>

            {formError ? (
              <p className="inline-error add-agent-error" role="alert">
                {formError}
              </p>
            ) : null}
          </div>

          <div className="dialog-footer">
            <Button variant="secondary" disabled={savingCustom} onClick={onClose}>
              Cancel
            </Button>
            <Button variant="primary" type="submit" loading={savingCustom}>
              {editingCustom ? "Save" : "Add agent"}
            </Button>
          </div>
        </form>
      ) : null}
    </Dialog>
  );
}
