import {
  type Account,
  type AccountKind,
  type AccountSignIn,
  accountKinds,
  BACKGROUND_SIGN_IN,
  BuiltInProviderKind,
  GROK_BUILD_LOGIN_ID,
  isDynamicAcpProvider,
  type ListedProviderKind,
  type PlanLimitReading,
  type PlanLimitWindow,
  type ProviderDiscovery,
  type RuntimeProjection,
  type SavedAcpAgent,
  USUAL_LOGIN_ACCOUNT_ID,
} from "@zli-v2/contracts";
import { type KeyboardEvent, type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import {
  accountKindLabel,
  accountNote,
  accountsFor,
  defaultAccountId,
  loginKey,
  signOutAccount,
  supportsAccounts,
  USUAL_LOGIN_LABEL,
  useAccounts,
  validateDraft,
} from "../accounts/accounts.js";
import { type AgentStatus, agentStatus, agentUsable, statusLine } from "../agent/agentStatus.js";
import { agentOff, loginOff, useOffList } from "../agent/agentsOff.js";
import { listSavedAcpAgents, removeAcpAgent } from "../agent/acpAgentsClient.js";
import { InstallAgentButton } from "../agent/InstallAgent.js";
import { listedDiscoveries, planLabel, providerDisplayName, signInCommand } from "../agent/providers.js";
import { AddAgentDialog } from "./AddAgentDialog.js";
import { accountTag, accountTags, OWN_LOGIN_LABEL } from "../chat/agentModels.js";
import { FreeResets } from "../limits/FreeResets.js";
import {
  formatPercent,
  formatResetIn,
  reloadPlanLimits,
  resetText,
  useKnownPlanLimits,
  detailWindows,
  windowGroups,
  windowLabel,
  windowLengthLabel,
  windowName,
} from "../limits/limits.js";
import { useCopyFeedback } from "../review/links.js";
import { runtimeOnWindows } from "../runtime/machine.js";
import { useRuntime } from "../runtime/RuntimeProvider.js";
import { UsageCircle } from "../sidebar/SidebarUsageStrip.js";
import { Button, IconButton } from "../ui/Button.js";
import { Field, Select } from "../ui/Field.js";
import { Icon } from "../ui/Icon.js";
import { MenuButton, type MenuItem } from "../ui/Menu.js";
import { ProviderMark } from "../ui/ProviderMark.js";
import { Switch } from "../ui/Switch.js";
import { installCommand } from "../welcome/welcome.js";
import { discoverProviders } from "../welcome/welcomeClient.js";
import { updateAppSettings } from "./appSettings.js";
import { SettingsGroup, SettingsPageHeader, SettingsSkeleton } from "./SettingsLayout.js";
import { ClaudeContextGroup, CompactingGroup, SidebarUsageGroup } from "./SidebarUsageSettings.js";
import { watchTerminalSignIn } from "./terminalSignIns.js";
import { useBackgroundSignIns } from "./useBackgroundSignIns.js";
import "./providers.css";

type Check = { status: "idle" } | { status: "checking" } | { status: "error"; message: string };

/** Coming back to the window after signing in elsewhere checks again, but not more often than this. */
const FOCUS_CHECK_MS = 15_000;

/**
 * Asks the runtime to look at every agent again, on open, on Re-check, and when the window gets focus back
 * (the usual moment after signing in from a terminal). `clearProblem` forgets an agent's failed run first.
 */
function useAgentCheck() {
  const { dispatch } = useRuntime();
  const [check, setCheck] = useState<Check>({ status: "idle" });
  const [fresh, setFresh] = useState<ProviderDiscovery[]>();
  const last = useRef(0);
  const run = useCallback(
    async (clearProblem?: ListedProviderKind) => {
      last.current = Date.now();
      setCheck({ status: "checking" });
      const result = await discoverProviders(dispatch, clearProblem);
      if (result.ok) {
        setFresh(result.value);
        setCheck({ status: "idle" });
      } else setCheck({ status: "error", message: result.error });
    },
    [dispatch],
  );
  useEffect(() => {
    void run();
    const onFocus = () => {
      if (Date.now() - last.current >= FOCUS_CHECK_MS) void run();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [run]);
  return { check, fresh, run };
}

type Editing = {
  provider: ListedProviderKind;
  id?: string;
  label: string;
  kind: AccountKind;
  apiKey: string;
  shareSetup: boolean;
};

/**
 * The agents that get a group of their own: installed ones, and any with saved accounts, in the order the
 * New agent dialog shows them. The rest are listed together as not installed.
 */
function shownProviders(
  providers: readonly ProviderDiscovery[] | undefined,
  accounts: readonly Account[],
): ListedProviderKind[] {
  const listed = listedDiscoveries(providers);
  const found = new Set(listed.flatMap((entry) => (entry.status === "found" ? [entry.provider] : [])));
  const builtIns: ListedProviderKind[] = BuiltInProviderKind.options.filter(
    (provider) =>
      found.has(provider) ||
      (supportsAccounts(provider) &&
        accountsFor(accounts, provider).length > 0 &&
        (provider !== "grok" || !providers?.some((entry) => entry.status === "found" && entry.bundled))),
  );
  const dynamicAcp: ListedProviderKind[] = listed
    .filter((entry) => entry.status === "found" && isDynamicAcpProvider(entry.provider))
    .map((entry) => entry.provider);
  return [...builtIns, ...dynamicAcp];
}

/** One agent in the list on the left. Only installed agents (and added ACP agents) appear here. */
export type ProviderRow = {
  provider: ListedProviderKind;
  name: string;
  entry: ProviderDiscovery | undefined;
  status: AgentStatus;
  full: boolean;
};

/** Ready to run first, then the ones that need a sign-in or a plan, then the ones not on this computer. */
function rankOf(status: AgentStatus): number {
  if (status.kind === "missing") return 2;
  return status.kind === "checking" || !agentUsable(status) ? 1 : 0;
}

/** Installed built-in agents and added ACP agents, sorted by readiness. Uninstalled agents live in Add agent. */
export function providerRows(
  discovered: readonly ProviderDiscovery[] | undefined,
  accounts: readonly Account[],
): ProviderRow[] {
  const shown = shownProviders(discovered, accounts).map((provider): ProviderRow => {
    const entry = discovered?.find((candidate) => candidate.provider === provider);
    return { provider, name: providerDisplayName(provider, discovered), entry, status: agentStatus(entry), full: true };
  });
  // Array sort is stable, so agents of the same rank keep their order.
  shown.sort((a, b) => rankOf(a.status) - rankOf(b.status));
  return shown;
}

type Tone = "ok" | "warn" | "working" | "off";

/** The short state under an agent's name in the list, and on its pill. */
export function shortStatus(status: AgentStatus): { text: string; tone: Tone } {
  switch (status.kind) {
    case "subscription":
      return { text: status.plan ? `Signed in · ${status.plan}` : "Signed in", tone: "ok" };
    case "api-key":
      return { text: "API key", tone: "ok" };
    case "no-plan":
      return { text: "No active plan", tone: "warn" };
    case "signed-out":
      return { text: statusLine(status), tone: "warn" };
    case "missing":
      return { text: "Not installed", tone: "off" };
    case "checking":
      return { text: "Checking", tone: "working" };
    case "unknown":
      return { text: "Sign-in unknown", tone: "off" };
  }
}

const pillTone: Record<Tone, string> = { ok: " is-ok", warn: " is-warn", working: " is-working", off: "" };

/**
 * The agents as a vertical tab list: the arrow keys move the selection (and Home and End jump to the ends),
 * a click or Enter picks one. Only the selected agent is in the tab order, as in the Settings page list.
 */
function ProviderList({
  rows,
  selected,
  idPrefix,
  panelId,
  isOff,
  onSelect,
  onAdd,
}: {
  rows: readonly ProviderRow[];
  selected: ListedProviderKind;
  idPrefix: string;
  panelId: string;
  /** Switched off in this page, or every login of it is: the row dims and says Off. */
  isOff(provider: ListedProviderKind): boolean;
  onSelect(provider: ListedProviderKind): void;
  onAdd(): void;
}) {
  const refs = useRef<Partial<Record<ListedProviderKind, HTMLButtonElement | null>>>({});
  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = rows.findIndex((row) => row.provider === selected);
    const last = rows.length - 1;
    const target =
      event.key === "ArrowDown" || event.key === "ArrowRight"
        ? index >= last
          ? 0
          : index + 1
        : event.key === "ArrowUp" || event.key === "ArrowLeft"
          ? index <= 0
            ? last
            : index - 1
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? last
              : undefined;
    const next = target === undefined ? undefined : rows[target];
    if (!next) return;
    event.preventDefault();
    onSelect(next.provider);
    refs.current[next.provider]?.focus();
  };
  return (
    <div className="providers-list" role="tablist" aria-label="Agents" aria-orientation="vertical" onKeyDown={onKey}>
      {rows.map((row) => {
        const on = row.provider === selected;
        const off = row.full && isOff(row.provider);
        const line = off ? { text: "Off", tone: "off" as const } : shortStatus(row.status);
        return (
          <button
            key={row.provider}
            ref={(node) => {
              refs.current[row.provider] = node;
            }}
            type="button"
            role="tab"
            id={`${idPrefix}-${row.provider}`}
            aria-selected={on}
            aria-controls={panelId}
            tabIndex={on ? 0 : -1}
            className={`providers-tab${on ? " is-selected" : ""}${row.full ? "" : " is-missing"}${off ? " is-off" : ""}`}
            onClick={() => onSelect(row.provider)}
          >
            <span className="providers-tab-mark" aria-hidden="true">
              <ProviderMark
                provider={row.provider}
                iconUrl={row.entry?.status === "found" ? row.entry.iconUrl : undefined}
                size={18}
              />
            </span>
            <span className="providers-tab-copy">
              <span className="providers-tab-name">{row.name}</span>
              <span className={`providers-tab-status is-${line.tone}`}>
                {!off && row.entry?.status === "found" && row.entry.acpSource
                  ? row.entry.acpSource === "registry"
                    ? "ACP Registry"
                    : "Custom ACP"
                  : line.text}
              </span>
            </span>
          </button>
        );
      })}
      <button type="button" className="providers-add-btn" onClick={onAdd} onKeyDown={(e) => e.stopPropagation()}>
        <Icon name="plus" size={14} />
        <span>Add agent</span>
      </button>
    </div>
  );
}

/** The top of an agent's detail: its mark, name, where it is installed, its state, and the next step. */
function ProviderHeader({ row, off = false, actions }: { row: ProviderRow; off?: boolean; actions?: ReactNode }) {
  const line = shortStatus(row.status);
  const where =
    row.entry?.status === "found" ? [row.entry.version, row.entry.path].filter(Boolean).join(" · ") : undefined;
  return (
    <header className="providers-head">
      <span className="providers-head-mark" aria-hidden="true">
        <ProviderMark
          provider={row.provider}
          iconUrl={row.entry?.status === "found" ? row.entry.iconUrl : undefined}
          size={24}
        />
      </span>
      <span className="providers-head-copy">
        <span className="providers-head-title">
          <h4 className="providers-head-name">{row.name}</h4>
          <span className={`zli-pill${pillTone[line.tone]}`}>{line.text}</span>
          {off ? <span className="zli-pill providers-head-off">Off in ZLI</span> : null}
        </span>
        {where ? (
          <span className="providers-head-where" title={where}>
            {where}
          </span>
        ) : null}
      </span>
      {actions ? <span className="providers-head-actions">{actions}</span> : null}
    </header>
  );
}

/** Settings that belong to one agent, shown under its accounts. */
function agentSettingsFor(provider: ListedProviderKind): ReactNode {
  return provider === "claude-code" ? <ClaudeContextGroup /> : null;
}

export function AccountsSection({
  projection,
  onSignIn,
  selected: selectedProp,
  onSelect,
}: {
  projection: RuntimeProjection | undefined;
  onSignIn?(account: Account): Promise<string | undefined>;
  /**
   * The agent open on the right. Settings keeps it while the dialog is open, so going to another page and back
   * comes back to the same agent. Without `onSelect` the section keeps its own choice.
   */
  selected?: ListedProviderKind | undefined;
  onSelect?(provider: ListedProviderKind): void;
}) {
  const [localSelected, setLocalSelected] = useState<ListedProviderKind | undefined>(selectedProp);
  const chosen = onSelect ? selectedProp : localSelected;
  const choose = onSelect ?? setLocalSelected;
  const idPrefix = useId();
  const panelId = `${idPrefix}-detail`;
  const detailRef = useRef<HTMLDivElement>(null);
  const { dispatch } = useRuntime();
  const { state, accounts, reload, refresh, save, remove, setDefault } = useAccounts();
  const { check, fresh, run: recheck } = useAgentCheck();
  const background = useBackgroundSignIns(() => {
    refresh();
    void recheck();
  });
  const readings = useKnownPlanLimits();
  const off = useOffList();
  // The projection follows every change the runtime announces; the check's own answer covers the moment before.
  const discovered = projection?.providers ?? fresh;
  const [editing, setEditing] = useState<Editing>();
  const [problem, setProblem] = useState<string>();
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<string>();
  const [addOpen, setAddOpen] = useState(false);
  const [editingCustomAcp, setEditingCustomAcp] = useState<SavedAcpAgent>();
  const [savedAcpAgents, setSavedAcpAgents] = useState<SavedAcpAgent[]>([]);
  const labelRef = useRef<HTMLInputElement>(null);
  const terminalWatchers = useRef(new Set<() => void>());
  const loadSavedAcp = useCallback(async () => {
    try {
      setSavedAcpAgents(await listSavedAcpAgents(dispatch));
    } catch {
      // Optional when older runtime does not expose acp.agents.list
    }
  }, [dispatch]);
  const dynamicProviderSignature = useMemo(
    () =>
      (discovered ?? [])
        .filter((entry) => entry.status === "found" && entry.acpSource)
        .map((entry) => `${entry.provider}:${entry.displayName}:${entry.status === "found" ? entry.path : ""}`)
        .join("|"),
    [discovered],
  );
  useEffect(() => {
    if (dynamicProviderSignature !== undefined) void loadSavedAcp();
  }, [loadSavedAcp, dynamicProviderSignature]);
  useEffect(() => {
    const watchers = terminalWatchers.current;
    return () => {
      for (const stop of watchers) stop();
      watchers.clear();
    };
  }, []);
  const rows = useMemo(() => providerRows(discovered, accounts), [discovered, accounts]);
  const installedCount = rows.filter((row) => row.full).length;
  const unsupported = BuiltInProviderKind.options
    .filter((provider) => !supportsAccounts(provider))
    .map((provider) => providerDisplayName(provider, discovered));
  const platform = runtimeOnWindows() ? "windows" : "posix";
  const checking = check.status === "checking";

  const header = (
    <SettingsPageHeader title="Providers">
      Who each agent is signed in as on this computer, and what it pays with. An agent can also run under another login
      or API key you add here.
    </SettingsPageHeader>
  );
  // Plan limits read from these same logins, so the sidebar card is set up here too. It works without the
  // sign-in check, so it shows while that check runs or after it fails.
  // Claude context moves to Claude Code's own detail once the list shows; until then it stays reachable here.
  const usageGroups = (
    <>
      <SidebarUsageGroup providers={discovered} />
      <CompactingGroup />
      {discovered ? null : <ClaudeContextGroup />}
    </>
  );

  const checkLine =
    check.status === "error" ? (
      <div className="accounts-check">
        <p className="inline-error" role="alert">
          <Icon name="alert" size={13} />
          {check.message} What is shown below may be out of date.
        </p>
        <Button size="sm" onClick={() => void recheck()}>
          Try again
        </Button>
      </div>
    ) : (
      <div className="accounts-check">
        {checking ? (
          <p className="loading-line">
            <span className="spinner" aria-hidden="true" />
            Checking each agent's sign-in
          </p>
        ) : (
          <p className="settings-footnote">
            Read from each agent's own files on this computer. A plan shows when the agent records it.
          </p>
        )}
        <Button size="sm" variant="ghost" icon="reload" disabled={checking} onClick={() => void recheck()}>
          Re-check
        </Button>
      </div>
    );

  if (!discovered) {
    return (
      <>
        {header}
        {check.status === "error" ? (
          checkLine
        ) : (
          <SettingsSkeleton label="Checking each agent's sign-in" count={4} icon />
        )}
        {usageGroups}
      </>
    );
  }

  const run = async (work: () => Promise<unknown>): Promise<boolean> => {
    setSaving(true);
    setError(undefined);
    try {
      await work();
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const startEdit = (provider: ListedProviderKind, account?: Account) => {
    setConfirmDelete(undefined);
    setProblem(undefined);
    setError(undefined);
    const kinds = accountKinds(provider);
    flushSync(() =>
      setEditing(
        account
          ? {
              provider,
              id: account.id,
              label: account.label,
              kind: account.kind,
              apiKey: "",
              shareSetup: account.shareSetup ?? true,
            }
          : { provider, label: "", kind: kinds[0] ?? "api-key", apiKey: "", shareSetup: true },
      ),
    );
    labelRef.current?.focus();
  };

  const submit = async () => {
    if (!editing) return;
    const invalid = validateDraft(editing, editing.id === undefined);
    if (invalid) {
      setProblem(invalid);
      return;
    }
    setProblem(undefined);
    const apiKey = editing.kind === "api-key" ? editing.apiKey.trim() : "";
    const before = new Set(accounts.map((account) => account.id));
    let added: Account | undefined;
    const saved = await run(async () => {
      const result = await save({
        provider: editing.provider,
        label: editing.label.trim(),
        kind: editing.kind,
        ...(editing.id ? { id: editing.id } : {}),
        ...(apiKey ? { apiKey } : {}),
        ...(editing.kind === "sign-in" ? { shareSetup: editing.shareSetup } : {}),
      });
      added = result.accounts.find((account) => !before.has(account.id));
    });
    if (!saved) return;
    setEditing(undefined);
    // A new sign-in account has no login yet, so its sign-in starts right away.
    if (added?.kind === "sign-in" && canSignIn(added)) void signIn(added);
  };

  const canSignIn = (account: Account) =>
    account.kind === "sign-in" && Boolean(onSignIn || BACKGROUND_SIGN_IN[account.provider]);

  // Agents with a login command sign in in the background and go straight to the browser; the rest
  // sign in in a terminal, as before.
  const signIn = async (account: Account) => {
    setError(undefined);
    const outcome = BACKGROUND_SIGN_IN[account.provider] ? await background.start(account.id) : "terminal";
    if (outcome !== "terminal") {
      if (outcome) setError(outcome);
      return;
    }
    if (!onSignIn) return;
    const failure = await onSignIn(account);
    if (failure) {
      setError(failure);
      return;
    }
    void recheck();
    // A terminal sign-in ends inside the agent, which tells ZLI nothing, so watch for the login it writes.
    const stop = watchTerminalSignIn(dispatch, account.id, () => {
      refresh();
      void reloadPlanLimits(dispatch);
      void recheck();
    });
    terminalWatchers.current.add(stop);
  };

  // Switching off only changes what new chats are offered; nothing running stops.
  const setAgentOn = (provider: ListedProviderKind, on: boolean) =>
    updateAppSettings((current) => ({
      ...current,
      agentsOff: on
        ? current.agentsOff.filter((entry) => entry !== provider)
        : [...current.agentsOff.filter((entry) => entry !== provider), provider],
    }));
  const setLoginOn = (provider: ListedProviderKind, accountId: string, on: boolean) => {
    const key = loginKey(provider, accountId);
    updateAppSettings((current) => ({
      ...current,
      accountsOff: on
        ? current.accountsOff.filter((entry) => entry !== key)
        : [...current.accountsOff.filter((entry) => entry !== key), key],
    }));
  };

  const setDraft = (patch: Partial<Editing>) => setEditing((current) => (current ? { ...current, ...patch } : current));
  const editingAccount = editing?.id ? accounts.find((account) => account.id === editing.id) : undefined;

  const editor = (provider: ListedProviderKind) => {
    if (editing?.provider !== provider) return null;
    const kinds = accountKinds(provider);
    const name = providerDisplayName(provider, projection?.providers);
    const signInNote = editing.id ? undefined : signInFootnote(provider, Boolean(onSignIn));
    return (
      <form
        className="account-editor zli-block"
        aria-label={editing.id ? `Edit ${name} account` : `New ${name} account`}
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <Field label="Name" hint="Shown on the agent's tile, so you can tell accounts apart.">
          <input
            ref={labelRef}
            className="input input-sm"
            value={editing.label}
            maxLength={60}
            placeholder="Work"
            onChange={(event) => setDraft({ label: event.target.value })}
          />
        </Field>
        {kinds.length > 1 && !editing.id ? (
          <Field label="Kind">
            <Select<AccountKind>
              className="input-sm"
              label="Kind"
              value={editing.kind}
              options={kinds.map((kind) => ({ value: kind, label: accountKindLabel[kind] }))}
              onChange={(kind) => setDraft({ kind })}
            />
          </Field>
        ) : null}
        {editing.kind === "api-key" ? (
          <Field
            label="API key"
            hint={
              editingAccount?.keyHint
                ? `Leave empty to keep the key ending ${editingAccount.keyHint.replace("…", "")}.`
                : "Stays on this computer, in a file only you can read."
            }
          >
            <input
              className="input input-sm is-mono"
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={editing.apiKey}
              onChange={(event) => setDraft({ apiKey: event.target.value })}
            />
          </Field>
        ) : signInNote ? (
          <p className="settings-footnote">{signInNote}</p>
        ) : null}
        {editing.kind === "sign-in" ? (
          <Switch
            label="Use my usual setup"
            hint="Links your skills and agents and copies your settings. The login is never shared."
            checked={editing.shareSetup}
            onChange={(shareSetup) => setDraft({ shareSetup })}
          />
        ) : null}
        {problem || error ? (
          <p className="inline-error" role="alert">
            <Icon name="alert" size={13} />
            {problem ?? error}
          </p>
        ) : null}
        <div className="account-editor-actions">
          <Button
            size="sm"
            onClick={() => {
              setEditing(undefined);
              setProblem(undefined);
              setError(undefined);
            }}
          >
            Cancel
          </Button>
          <Button size="sm" variant="primary" type="submit" loading={saving}>
            {editing.id ? "Save changes" : editing.kind === "sign-in" && signInNote ? "Add and sign in" : "Add account"}
          </Button>
        </div>
      </form>
    );
  };

  const accountsReady = state.status === "ready";
  const current = rows.find((row) => row.provider === chosen) ?? rows[0];
  const select = (provider: ListedProviderKind) => {
    choose(provider);
    if (detailRef.current) detailRef.current.scrollTop = 0;
  };

  const missingDetail = (row: ProviderRow) => {
    const command = installCommand(row.provider, platform);
    return (
      <>
        <ProviderHeader
          row={row}
          actions={
            <>
              {command ? <CopyCommand label={`Copy the install command for ${row.name}`} command={command} /> : null}
              <InstallAgentButton provider={row.provider} name={row.name} size="xs" />
            </>
          }
        />
        <SettingsGroup title="Install" label={`Install ${row.name}`} bare>
          <ul className="mcp-rows">
            <li className="mcp-row accounts-usual is-missing">
              <span className="mcp-row-copy">
                <strong>Not on this computer</strong>
                <span className="mcp-row-detail">
                  {command ? (
                    <>
                      Install with <code>{command}</code>, or choose Install to run it here.
                    </>
                  ) : row.entry?.status === "missing" ? (
                    row.entry.reason
                  ) : null}
                </span>
              </span>
            </li>
          </ul>
        </SettingsGroup>
        {agentSettingsFor(row.provider)}
      </>
    );
  };

  const fullDetail = (row: ProviderRow) => {
    const { provider, name, status } = row;
    const bundled = row.entry?.status === "found" && row.entry.bundled;
    const grokCli = row.entry?.status === "found" && row.entry.grokCli;
    const sdkProgress = bundled ? background.signIns[GROK_BUILD_LOGIN_ID] : undefined;
    const signOut = (accountId: string) =>
      void run(async () => {
        await signOutAccount(dispatch, accountId);
        await background.cancel(accountId);
        refresh();
        await recheck(provider);
      });
    const own = accountsFor(accounts, provider);
    const tags = accountTags(accounts, provider, row.entry?.status === "found" ? row.entry.login?.email : undefined);
    const usualIsDefault = !own.some((account) => account.default);
    const canAdd = accountsReady && supportsAccounts(provider);
    const usualPlan = status.kind === "subscription" ? status.plan : undefined;
    const usualEmail = status.kind === "subscription" || status.kind === "no-plan" ? status.email : undefined;
    const readingOf = (accountId: string) =>
      readings.find((reading) => reading.provider === provider && reading.accountId === accountId);
    const windowsOf = (accountId: string) => {
      const reading = readingOf(accountId);
      return reading?.state === "ok" ? detailWindows(reading) : [];
    };
    // New chats get this login: the default, or the next one still on when the default is switched off.
    const startsWith = defaultAccountId(accounts, provider, off.accounts);
    const agentSwitchedOff = off.agents.includes(provider);
    const now = Date.now();
    const defaultItem = (accountId: string, label: string): MenuItem => ({
      label: "Make default",
      ariaLabel: `Use ${label} for ${name} by default`,
      icon: "check",
      disabled: saving,
      run: () => void run(() => setDefault(provider, accountId)),
    });
    const form = editor(provider);
    const usualReading = readingOf(USUAL_LOGIN_ACCOUNT_ID);
    const usualProblem =
      status.kind === "signed-out" || status.kind === "no-plan" ? status.problem?.message : undefined;
    return (
      <>
        <ProviderHeader
          row={row}
          off={agentOff(off, provider, accounts)}
          actions={
            <>
              {grokCli ? (
                <Button size="xs" disabled={checking} onClick={() => void recheck(provider)}>
                  Check again
                </Button>
              ) : bundled ? (
                sdkProgress?.state === "waiting" ? (
                  <Button size="xs" onClick={() => void background.cancel(GROK_BUILD_LOGIN_ID)}>
                    Cancel
                  </Button>
                ) : status.kind !== "api-key" ? (
                  <>
                    <Button
                      size="xs"
                      disabled={saving}
                      onClick={() =>
                        void run(async () => {
                          const error = await background.start(GROK_BUILD_LOGIN_ID);
                          if (error) throw new Error(error);
                        })
                      }
                    >
                      {status.kind === "subscription" ? "Change account" : "Sign in"}
                    </Button>
                    {status.kind === "subscription" ? (
                      <Button size="xs" variant="ghost" disabled={saving} onClick={() => signOut(GROK_BUILD_LOGIN_ID)}>
                        Sign out
                      </Button>
                    ) : null}
                  </>
                ) : null
              ) : (
                <UsualActions
                  status={status}
                  name={name}
                  provider={provider}
                  checking={checking}
                  onCheck={(clearProblem) => void recheck(clearProblem ? provider : undefined)}
                />
              )}
              <Switch
                className="providers-head-switch"
                label={`Use ${name}`}
                ariaLabel={`Use ${name} in ZLI`}
                checked={!agentSwitchedOff}
                onChange={(on) => setAgentOn(provider, on)}
              />
            </>
          }
        />
        <SettingsGroup title="Accounts" label={`${name} accounts`} bare>
          <ul className={`account-list${agentSwitchedOff ? " is-agent-off" : ""}`}>
            <AccountRow
              className={`accounts-usual is-${status.kind}`}
              avatar={<ProviderMark provider={provider} size={16} />}
              name={grokCli ? "Grok CLI" : OWN_LOGIN_LABEL}
              kind={status.kind === "api-key" ? "API key" : undefined}
              state={usualLoginState(status, usualReading)}
              isDefault={own.length > 0 && startsWith === USUAL_LOGIN_ACCOUNT_ID}
              on={!loginOff(off, provider, USUAL_LOGIN_ACCOUNT_ID)}
              onToggle={(on) => setLoginOn(provider, USUAL_LOGIN_ACCOUNT_ID, on)}
              loginName={OWN_LOGIN_LABEL}
              details={[usualEmail, usualPlan]}
              info={
                grokCli
                  ? "This login runs chats through the unified Grok CLI. Use Add account for a separate ZLI login."
                  : bundled
                    ? "Grok Build uses a separate login in ZLI. CURSOR_API_KEY takes priority over browser sign-in."
                    : statusDetail(status, name, provider)
              }
              progress={sdkProgress ? <SignInProgress signIn={sdkProgress} /> : undefined}
              warning={
                usualProblem
                  ? `Its last run said: “${usualProblem}”`
                  : usualReading?.state === "expired"
                    ? usualReading.message
                    : undefined
              }
              windows={windowsOf(USUAL_LOGIN_ACCOUNT_ID)}
              resets={<FreeResets reading={usualReading} name={name} now={now} />}
              now={now}
              menu={canAdd && !usualIsDefault ? [defaultItem(USUAL_LOGIN_ACCOUNT_ID, USUAL_LOGIN_LABEL)] : []}
            />
            {own.map((account) => {
              const reading = readingOf(account.id);
              const progress = background.signIns[account.id];
              const menu: MenuItem[] = [
                {
                  label: "Edit",
                  ariaLabel: `Edit ${account.label}`,
                  icon: "pencil",
                  disabled: saving,
                  run: () => startEdit(provider, account),
                },
                ...(canSignIn(account) && progress?.state !== "waiting"
                  ? [
                      {
                        label: account.status === "signed-in" ? "Sign in again" : "Sign in",
                        ariaLabel: `Sign in to ${account.label}`,
                        icon: "user" as const,
                        disabled: saving,
                        run: () => void signIn(account),
                      },
                    ]
                  : []),
                ...(bundled &&
                account.kind === "sign-in" &&
                account.status === "signed-in" &&
                progress?.state !== "waiting"
                  ? [{ label: "Sign out", icon: "user" as const, disabled: saving, run: () => signOut(account.id) }]
                  : []),
                ...(account.default ? [] : [defaultItem(account.id, account.label)]),
                { separator: true },
                {
                  label: "Delete",
                  ariaLabel: `Delete ${account.label}`,
                  icon: "trash",
                  tone: "danger",
                  disabled: saving,
                  run: () => setConfirmDelete(account.id),
                },
              ];
              return (
                <AccountRow
                  key={account.id}
                  avatar={tags.get(account.id) ?? accountTag(account.label)}
                  name={account.label}
                  kind={account.kind === "sign-in" ? undefined : accountKindLabel[account.kind]}
                  state={savedLoginState(account, reading)}
                  isDefault={startsWith === account.id}
                  on={!loginOff(off, provider, account.id)}
                  onToggle={(on) => setLoginOn(provider, account.id, on)}
                  loginName={account.label}
                  details={[
                    account.kind === "api-key" && account.keyHint
                      ? `•••• ${account.keyHint.replace("…", "")}`
                      : undefined,
                    planOf(reading),
                  ]}
                  info={accountNote(account)}
                  warning={reading?.state === "expired" ? reading.message : undefined}
                  progress={progress ? <SignInProgress signIn={progress} /> : undefined}
                  windows={windowsOf(account.id)}
                  resets={<FreeResets reading={reading} name={account.label} now={now} />}
                  now={now}
                  menu={confirmDelete === account.id ? [] : menu}
                  actions={
                    confirmDelete === account.id ? (
                      <>
                        <span className="account-row-ask">Delete {account.label}?</span>
                        <Button
                          variant="ghost"
                          size="xs"
                          className="is-danger"
                          disabled={saving}
                          onClick={async () => {
                            if (await run(() => remove(account.id))) {
                              setConfirmDelete(undefined);
                              if (editing?.id === account.id) setEditing(undefined);
                            }
                          }}
                        >
                          Delete
                        </Button>
                        <Button variant="ghost" size="xs" onClick={() => setConfirmDelete(undefined)}>
                          Keep
                        </Button>
                      </>
                    ) : progress?.state === "waiting" ? (
                      <>
                        {progress.url ? (
                          <Button variant="ghost" size="xs" onClick={() => background.reopen(progress.url ?? "")}>
                            Open page again
                          </Button>
                        ) : null}
                        <Button
                          variant="ghost"
                          size="xs"
                          aria-label={`Stop signing in to ${account.label}`}
                          onClick={() => void background.cancel(account.id)}
                        >
                          Cancel
                        </Button>
                      </>
                    ) : null
                  }
                />
              );
            })}
            {form ? <li className="account-editor-item">{form}</li> : null}
            {canAdd && !form ? (
              <li className="account-add">
                <button
                  type="button"
                  disabled={saving}
                  aria-label={`Add ${name} account`}
                  onClick={() => startEdit(provider)}
                >
                  <Icon name="plus" size={14} />
                  <span className="account-add-label">Add account</span>
                  <span className="account-add-hint">
                    {accountKinds(provider)
                      .map((kind) => accountKindHint[kind])
                      .join(", or ")}
                  </span>
                </button>
              </li>
            ) : null}
          </ul>
        </SettingsGroup>
        {agentSettingsFor(provider)}
      </>
    );
  };

  return (
    <>
      {header}
      {checkLine}
      {state.status === "loading" ? <SettingsSkeleton label="Loading the accounts you added" count={2} icon /> : null}
      {state.status === "error" ? (
        <div className="accounts-check">
          <p className="inline-error" role="alert">
            <Icon name="alert" size={13} />
            {state.message}
          </p>
          <Button size="sm" onClick={reload}>
            Try again
          </Button>
        </div>
      ) : null}
      {state.status === "ready" && state.result.problem ? (
        <p className="inline-error" role="alert">
          <Icon name="alert" size={13} />
          {state.result.problem} Saving starts a new list.
        </p>
      ) : null}
      {installedCount === 0 ? (
        <div className="providers-empty zli-well">
          <p className="settings-empty">
            No coding agent is installed on this computer yet. Add one from the ACP Registry, install a built-in CLI, or
            configure a custom ACP agent.
          </p>
          <Button
            size="sm"
            variant="primary"
            icon="plus"
            onClick={() => {
              setEditingCustomAcp(undefined);
              setAddOpen(true);
            }}
          >
            Add agent
          </Button>
        </div>
      ) : null}
      {current ? (
        <div className="providers">
          <div className="providers-box zli-well">
            <ProviderList
              rows={rows}
              selected={current.provider}
              idPrefix={idPrefix}
              panelId={panelId}
              isOff={(provider) => agentOff(off, provider, accounts)}
              onSelect={select}
              onAdd={() => {
                setEditingCustomAcp(undefined);
                setAddOpen(true);
              }}
            />
            <div
              ref={detailRef}
              className="providers-detail zli-block"
              role="tabpanel"
              id={panelId}
              aria-labelledby={`${idPrefix}-${current.provider}`}
            >
              {isDynamicAcpProvider(current.provider)
                ? (() => {
                    const savedAcp = savedAcpAgents.find((agent) => agent.id === current.provider);
                    const agentSwitchedOff = off.agents.includes(current.provider);
                    return (
                      <>
                        <ProviderHeader
                          row={current}
                          off={agentOff(off, current.provider, accounts)}
                          actions={
                            <>
                              {savedAcp?.source === "custom" ? (
                                <Button
                                  size="xs"
                                  disabled={saving}
                                  onClick={() => {
                                    setEditingCustomAcp(savedAcp);
                                    setAddOpen(true);
                                  }}
                                >
                                  Edit
                                </Button>
                              ) : null}
                              <Button
                                size="xs"
                                variant="ghost"
                                className="is-danger"
                                disabled={saving}
                                onClick={() =>
                                  void run(async () => {
                                    if (!isDynamicAcpProvider(current.provider)) return;
                                    await removeAcpAgent(dispatch, current.provider);
                                    await loadSavedAcp();
                                    await recheck();
                                  })
                                }
                              >
                                Remove
                              </Button>
                              <Switch
                                className="providers-head-switch"
                                label={`Use ${current.name}`}
                                ariaLabel={`Use ${current.name} in ZLI`}
                                checked={!agentSwitchedOff}
                                onChange={(on) => setAgentOn(current.provider, on)}
                              />
                            </>
                          }
                        />
                        <SettingsGroup title="ACP Configuration" label={`${current.name} configuration`} bare>
                          <ul className="mcp-rows">
                            {savedAcp?.description ? (
                              <li className="mcp-row">
                                <span className="mcp-row-copy">
                                  <strong>About</strong>
                                  <span className="mcp-row-detail">{savedAcp.description}</span>
                                </span>
                              </li>
                            ) : null}
                            <li className="mcp-row">
                              <span className="mcp-row-copy">
                                <strong>Command</strong>
                                <span className="mcp-row-detail">
                                  <code>
                                    {savedAcp
                                      ? [savedAcp.command, ...savedAcp.args].join(" ")
                                      : current.entry?.status === "found"
                                        ? current.entry.path
                                        : ""}
                                  </code>
                                </span>
                              </span>
                            </li>
                            {savedAcp?.env && Object.keys(savedAcp.env).length > 0 ? (
                              <li className="mcp-row">
                                <span className="mcp-row-copy">
                                  <strong>Environment variables</strong>
                                  <span className="mcp-row-detail">
                                    <code>{Object.keys(savedAcp.env).join(", ")}</code>
                                  </span>
                                </span>
                              </li>
                            ) : null}
                          </ul>
                        </SettingsGroup>
                      </>
                    );
                  })()
                : current.full
                  ? fullDetail(current)
                  : missingDetail(current)}
            </div>
          </div>
        </div>
      ) : null}
      {addOpen ? (
        <AddAgentDialog
          discovered={discovered}
          savedAcpAgents={savedAcpAgents}
          editingCustom={editingCustomAcp}
          onClose={() => {
            setAddOpen(false);
            setEditingCustomAcp(undefined);
          }}
          onChanged={(selectedProvider) => {
            void loadSavedAcp();
            void recheck();
            if (selectedProvider) choose(selectedProvider);
          }}
        />
      ) : null}
      {error && !editing ? (
        <p className="inline-error" role="alert">
          <Icon name="alert" size={13} />
          {error}
        </p>
      ) : null}
      <p className="settings-footnote">
        Agents keep the account they started with, even after you switch it off. {unsupported.join(" and ")} do not
        support accounts yet.
      </p>
      {usageGroups}
    </>
  );
}

const accountKindHint: Record<AccountKind, string> = { "sign-in": "Sign in", "api-key": "paste an API key" };

/** What happens after a sign-in account is saved: its sign-in page opens, or a terminal for agents that sign in there. */
function signInFootnote(provider: ListedProviderKind, hasTerminal: boolean): string | undefined {
  if (BACKGROUND_SIGN_IN[provider]) return "Adding it opens the agent's sign-in page in your browser.";
  return hasTerminal ? "Adding it opens a terminal where the agent asks you to sign in." : undefined;
}

function planOf(reading: PlanLimitReading | undefined): string | undefined {
  return reading?.plan ? planLabel(reading.plan) : undefined;
}

type LoginState = { text: string; tone: Tone };

/** The usual login's state on its pill. A sign-in the plan reading says went stale asks to sign in again. */
function usualLoginState(status: AgentStatus, reading: PlanLimitReading | undefined): LoginState {
  if (reading?.state === "expired") return { text: "Sign in again", tone: "warn" };
  switch (status.kind) {
    case "subscription":
    case "api-key":
      return { text: "Signed in", tone: "ok" };
    case "no-plan":
      return { text: "No active plan", tone: "warn" };
    case "signed-out":
      return status.problem ? { text: "Sign in again", tone: "warn" } : { text: "Not signed in", tone: "warn" };
    case "checking":
      return { text: "Checking", tone: "working" };
    case "missing":
      return { text: "Not installed", tone: "off" };
    case "unknown":
      return { text: "Sign-in unknown", tone: "off" };
  }
}

function savedLoginState(account: Account, reading: PlanLimitReading | undefined): LoginState {
  if (reading?.state === "expired") return { text: "Sign in again", tone: "warn" };
  if (reading?.state === "signed-out") return { text: "Not signed in", tone: "warn" };
  if (account.kind === "api-key") return { text: "Key saved", tone: "ok" };
  return account.status === "signed-in" ? { text: "Signed in", tone: "ok" } : { text: "Sign-in unknown", tone: "off" };
}

/**
 * One login as a compact block, short enough to list many: who it is over its email or key and plan, with its free
 * resets, the switch, and the "…" menu at the end, then how much of each plan limit it has used, side by side.
 * A login switched off stays listed, dimmed, so it can be switched back on.
 */
function AccountRow({
  className,
  avatar,
  name,
  kind,
  state,
  isDefault,
  on,
  onToggle,
  loginName,
  details,
  info,
  warning,
  progress,
  windows,
  resets,
  now,
  menu,
  actions,
}: {
  className?: string;
  /** Initials, or the agent's mark for the usual login. */
  avatar: ReactNode;
  name: string;
  kind?: string | undefined;
  state: LoginState;
  isDefault: boolean;
  on: boolean;
  onToggle(on: boolean): void;
  /** What the switch and menu call this login. */
  loginName: string;
  details: readonly (string | undefined)[];
  info?: string | undefined;
  warning?: string | undefined;
  progress?: ReactNode;
  windows: readonly PlanLimitWindow[];
  /** Its free resets, shown only while the login is on. */
  resets?: ReactNode;
  now: number;
  menu: readonly MenuItem[];
  actions?: ReactNode;
}) {
  const shown = [kind, ...details].filter((detail): detail is string => Boolean(detail));
  // A login that works needs only a dot; words are kept for the ones that need a look.
  const fine = on && state.tone === "ok";
  const about = info ? `${state.text}. ${info}` : state.text;
  const limitGroups = windowGroups(windows);
  return (
    <li className={`account-row zli-block${on ? "" : " is-off"}${className ? ` ${className}` : ""}`}>
      <div className="account-row-top">
        <span className={`account-row-avatar${typeof avatar === "string" ? "" : " is-mark"}`} aria-hidden="true">
          {avatar}
        </span>
        <span className="account-row-title">
          <strong className="account-row-name">{name}</strong>
          <span
            className={`zli-pill account-row-status${pillTone[on ? state.tone : "off"]}${fine ? " is-dot" : ""}`}
            data-tooltip={fine ? about : undefined}
          >
            {fine ? <span className="sr-only">{about}</span> : on ? state.text : "Off"}
          </span>
          {on && isDefault ? <span className="account-row-default">Default</span> : null}
          {info && !fine ? (
            <span className="account-row-info" data-tooltip={info}>
              <Icon name="info" size={13} aria-hidden="true" />
              <span className="sr-only">{info}</span>
            </span>
          ) : null}
          {shown.length > 0 ? <span className="account-row-detail">{shown.join(" · ")}</span> : null}
        </span>
        {on ? resets : null}
        <span className="account-row-controls">
          <Switch
            compact
            label="Use this account"
            ariaLabel={`Use ${loginName} for new chats`}
            checked={on}
            onChange={onToggle}
          />
          {menu.length > 0 ? (
            <MenuButton label={`More for ${loginName}`} tooltip="More" size="xs" items={() => [...menu]} />
          ) : (
            <span className="account-row-menu-space" aria-hidden="true" />
          )}
        </span>
      </div>
      {windows.length > 0 ? (
        <div className="account-row-limits">
          {limitGroups.own.map((window) => (
            <AccountLimit
              key={`${window.kind ?? ""}${window.scope ?? ""}${window.durationMinutes ?? ""}`}
              window={window}
              now={now}
            />
          ))}
          {limitGroups.pools.map((pool) => (
            <div key={pool.scope} className="account-limit-pool">
              <span className="account-limit-pool-name">{pool.scope}</span>
              {pool.windows.map((window) => (
                <AccountLimit
                  key={`${window.kind ?? ""}${window.scope ?? ""}${window.durationMinutes ?? ""}`}
                  window={window}
                  label={windowLengthLabel(window)}
                  now={now}
                />
              ))}
            </div>
          ))}
        </div>
      ) : null}
      {warning ? <p className="account-row-note is-warning">{warning}</p> : null}
      {progress ? <div className="account-row-note">{progress}</div> : null}
      {actions ? <div className="account-row-actions">{actions}</div> : null}
    </li>
  );
}

/** One plan limit on a login's block: a ring of the share used, with the share, its name, and the time to its reset. */
function AccountLimit({
  window,
  label = windowLabel(window),
  now,
}: {
  window: PlanLimitWindow;
  label?: string;
  now: number;
}) {
  const reset = resetText(window, now);
  const used = reset.passed ? 0 : Math.min(100, Math.max(0, window.usedPercent));
  return (
    <span className="account-limit">
      <UsageCircle percent={used} />
      <span className="account-limit-text">
        <span className="account-limit-share">
          <span className="account-limit-percent">{reset.passed ? "–" : formatPercent(used)}</span>
          <span className="account-limit-label" data-tooltip={sentence(`${windowName(window)} limit`.trim())}>
            {label}
          </span>
        </span>
        <span
          className="account-limit-reset"
          data-tooltip={reset.clock ? `${reset.text}, at ${reset.clock}` : reset.text}
        >
          <span className="sr-only">{reset.text}</span>
          {reset.clock ? <Icon name="rotate" size={10} aria-hidden="true" /> : null}
          <span aria-hidden="true">{reset.clock ? formatResetIn(window.resetsAt, now) : reset.text}</span>
        </span>
      </span>
    </span>
  );
}

function sentence(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** A background sign-in on its card: where to finish it, the code to type when there is one, or why it stopped. */
function SignInProgress({ signIn }: { signIn: AccountSignIn }) {
  const [copied, copy] = useCopyFeedback();
  if (signIn.state === "failed") {
    return <span className="account-signin is-warning">{signIn.message ?? "The sign-in stopped."} Try again.</span>;
  }
  if (signIn.state === "done") return <span className="account-signin is-done">Signed in.</span>;
  if (signIn.state === "cancelled") return null;
  return (
    <span className="account-signin" role="status">
      <span className="account-signin-line">
        <span className="spinner" aria-hidden="true" />
        {signIn.url ? "Finish signing in in your browser." : "Opening the sign-in page…"}
      </span>
      {signIn.code ? (
        <span className="account-signin-code">
          Enter this code on the page: <code>{signIn.code}</code>
          <button type="button" className="account-signin-copy" onClick={() => copy(signIn.code ?? "")}>
            {copied === "copied" ? "Copied" : "Copy"}
          </button>
        </span>
      ) : null}
      {signIn.url ? (
        <button type="button" className="account-signin-copy" onClick={() => copy(signIn.url ?? "")}>
          {copied === "copied" && !signIn.code ? "Link copied" : "Copy link"}
        </button>
      ) : null}
    </span>
  );
}

/**
 * What the agent's status means for the person, in a sentence, for the info mark on the usual login. A failed
 * run's own words show on the block itself.
 */
function statusDetail(status: AgentStatus, name: string, provider: ListedProviderKind): string {
  const command = signInCommand(provider);
  const signInHint = command
    ? `Run ${command} in a terminal to sign in, then choose Check again.`
    : `Sign in from ${name}'s own CLI, then choose Check again.`;
  switch (status.kind) {
    case "checking":
      return "ZLI is reading this agent's sign-in.";
    case "missing":
      return `${name} is no longer found on this computer. Accounts you added stay saved.`;
    case "signed-out":
      return status.problem ? signInHint : `${name} cannot run until it is signed in. ${signInHint}`;
    case "no-plan":
      return "Add a plan or credits to this account, or sign in with another, then choose Try again.";
    case "subscription":
      return status.plan
        ? `Plan read from ${name}'s sign-in on this computer.`
        : `${name} does not record the plan name where ZLI can read it. It still runs; a run that needs a plan will say so here.`;
    case "api-key":
      return "Billed to the key's API account. ZLI does not read or show the key.";
    case "unknown":
      return `${name} keeps its sign-in where ZLI cannot read it, such as the system keychain. It may still run; a failed run will say so here.`;
  }
}

/** The next step for the usual login: copy the sign-in command, check again, or clear a failed run. */
function UsualActions({
  status,
  name,
  provider,
  checking,
  onCheck,
}: {
  status: AgentStatus;
  name: string;
  provider: ListedProviderKind;
  checking: boolean;
  onCheck(clearProblem: boolean): void;
}) {
  if (status.kind === "checking" || status.kind === "subscription" || status.kind === "api-key") return null;
  const command = status.kind === "signed-out" ? signInCommand(provider) : undefined;
  const problem = status.kind === "signed-out" || status.kind === "no-plan" ? status.problem : undefined;
  const retry = status.kind === "no-plan";
  return (
    <>
      {command ? <CopyCommand label={`Copy the sign-in command for ${name}`} command={command} /> : null}
      <Button
        size="xs"
        disabled={checking}
        aria-label={`${retry ? "Try again with" : "Check again for"} ${name}`}
        onClick={() => onCheck(problem !== undefined)}
      >
        {retry ? "Try again" : "Check again"}
      </Button>
    </>
  );
}

function CopyCommand({ label, command }: { label: string; command: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <IconButton
      label={label}
      tooltip={copied ? "Copied" : "Copy command"}
      icon={copied ? "check" : "copy"}
      size="xs"
      iconSize={12}
      onClick={() => {
        void navigator.clipboard?.writeText(command).then(
          () => setCopied(true),
          () => undefined,
        );
      }}
    />
  );
}
