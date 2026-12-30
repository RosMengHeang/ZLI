import {
  awakeSummary,
  CLOUD_PROVIDER_PLANS,
  CloudProviderId,
  type CloudProviderStatus,
  type CloudSandboxInfo,
  MAX_REMOTE_MACHINES,
  type MachineSummary,
  RECOMMENDED_SANDBOX,
  type SandboxSetup,
} from "@zli-v2/contracts";
import { type FormEvent, type ReactNode, useCallback, useEffect, useRef, useState } from "react";

import { getBridge, type MachineBridge } from "../runtime/bridge.js";
import { SettingsSkeleton } from "../settings/SettingsLayout.js";
import type { BadgeTone } from "../ui/Badge.js";
import { Button, IconButton } from "../ui/Button.js";
import { Field, Select } from "../ui/Field.js";
import { Icon } from "../ui/Icon.js";
import { MenuButton, type MenuItem } from "../ui/Menu.js";
import { StateText } from "../ui/StateText.js";
import { CloudLogo } from "./CloudLogo.js";
import { machineStatus } from "./machineStatus.js";
import { useMachineView, wasCancelled } from "./useMachineView.js";

const PROVIDERS = CloudProviderId.options;
const GROUPS = [
  { kind: "sandbox", title: "Sandboxes" },
  { kind: "server", title: "Cloud servers" },
] as const;
/** Below this many sandboxes the whole list is in view, and a search box is only clutter. */
const SEARCH_FROM = 6;

/** What ZLI knows about one service. No `status` yet means it is still loading. */
type Account = { status?: CloudProviderStatus; boxes: CloudSandboxInfo[]; error?: string };
type Accounts = Partial<Record<CloudProviderId, Account>>;
/** What is running now: `box` for an action on one sandbox, none for one on a service. */
type Work = { label: string; box?: string };
type Screen =
  | { kind: "list" }
  | { kind: "services" }
  | { kind: "key"; provider: CloudProviderId }
  | { kind: "new"; provider?: CloudProviderId };

type Cloud = NonNullable<MachineBridge["cloud"]>;

/** Every sandbox from every connected service in one list, with the services themselves one step away. */
export function CloudPane({
  machine,
  onClose,
  onOpened,
}: {
  machine: MachineBridge;
  onClose(): void;
  onOpened(machineId: string): void;
}) {
  const cloud = machine.cloud;
  const view = useMachineView(machine);
  const [accounts, setAccounts] = useState<Accounts>({});
  const [screen, setScreen] = useState<Screen>({ kind: "list" });
  const [work, setWork] = useState<Work>();
  const [problem, setProblem] = useState<string>();
  const [query, setQuery] = useState("");
  /** A key that was just saved, so the list can say what comes next. */
  const [added, setAdded] = useState<CloudProviderId>();
  const isOpen = useRef(true);
  useEffect(() => {
    isOpen.current = true;
    return () => {
      isOpen.current = false;
    };
  }, []);
  const [setups, setSetups] = useState<SandboxSetup[]>([]);
  useEffect(() => {
    void machine.setup
      ?.list()
      .then(setSetups)
      .catch(() => undefined);
  }, [machine]);

  const load = useCallback(
    async (provider: CloudProviderId) => {
      if (!cloud) return;
      const account = await readAccount(cloud, provider);
      setAccounts((current) => ({ ...current, [provider]: account }));
    },
    [cloud],
  );
  const loadAll = useCallback(() => Promise.all(PROVIDERS.map(load)), [load]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  if (!cloud) return null;

  const run = async (next: Work, provider: CloudProviderId | undefined, action: () => Promise<unknown>) => {
    setWork(next);
    setProblem(undefined);
    try {
      await action();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!wasCancelled(message)) setProblem(message);
      // The sandbox may have woken or been created before the step that failed.
      if (provider && screen.kind !== "key") await load(provider);
    } finally {
      setWork(undefined);
    }
  };

  const connected = PROVIDERS.filter((provider) => accounts[provider]?.status?.configured);
  const loading = PROVIDERS.filter((provider) => !accounts[provider]);
  const machineFor = (box: CloudSandboxInfo): MachineSummary | undefined =>
    view?.machines.find((entry) => entry.cloud?.provider === box.provider && entry.cloud.remoteId === box.remoteId);

  const finish = async (result: Awaited<ReturnType<Cloud["resume"]>>) => {
    const { provider, remoteId } = result.sandbox;
    const added = result.view.machines.find(
      (entry) => entry.cloud?.provider === provider && entry.cloud.remoteId === remoteId,
    );
    if (added && (result.connected || added.link === "connected")) {
      // After the window closed, the machine shows in the list without taking over what the person does now.
      if (isOpen.current) onOpened(added.machineId);
      return;
    }
    setScreen({ kind: "list" });
    await load(provider);
  };

  /** A new machine opens on its setup, which already runs when a saved one was picked. */
  const startSetup = async (created: Awaited<ReturnType<Cloud["create"]>>, repo: string | undefined) => {
    const { provider, remoteId } = created.sandbox;
    const added = created.view.machines.find(
      (entry) => entry.cloud?.provider === provider && entry.cloud.remoteId === remoteId,
    );
    if (!added || !machine.setup) return;
    await machine.setup.want(added.machineId, true);
    // Its progress and any failure show in the setup window.
    if (repo && created.connected) void machine.setup.apply(added.machineId, repo).catch(() => undefined);
  };

  const open = (box: CloudSandboxInfo) => {
    const known = machineFor(box);
    if (known?.link === "connected") {
      onOpened(known.machineId);
      return;
    }
    void run({ label: "Waking up", box: keyOf(box) }, box.provider, async () =>
      finish(await cloud.resume({ provider: box.provider, remoteId: box.remoteId, label: box.name.slice(0, 60) })),
    );
  };

  const actions = (box: CloudSandboxInfo): MenuItem[] => {
    const plan = CLOUD_PROVIDER_PLANS[box.provider];
    const input = { provider: box.provider, remoteId: box.remoteId, label: box.name.slice(0, 60) };
    const act = (label: string, action: () => Promise<unknown>) =>
      void run({ label, box: keyOf(box) }, box.provider, async () => {
        await action();
        await load(box.provider);
      });
    const running = box.state === "running";
    return [
      ...(running && plan.canPause
        ? [{ label: "Pause", icon: "pause" as const, run: () => act("Pausing", () => cloud.pause(input)) }]
        : []),
      ...(running && plan.canStop
        ? [{ label: "Stop…", icon: "stop" as const, run: () => act("Stopping", () => cloud.stop(input)) }]
        : []),
      ...(box.keep
        ? []
        : [
            {
              label: "Delete…",
              icon: "trash" as const,
              tone: "danger" as const,
              run: () => act("Deleting", () => cloud.delete(input)),
            },
          ]),
    ];
  };

  const show = (next: Screen) => {
    setProblem(undefined);
    setAdded(undefined);
    setQuery("");
    setScreen(next);
  };

  const problemLine = problem ? (
    <p className="inline-error" role="alert">
      <Icon name="alert" size={13} />
      {problem}
    </p>
  ) : null;

  if (screen.kind === "key") {
    return (
      <KeyForm
        key={screen.provider}
        provider={screen.provider}
        busy={work !== undefined}
        problem={problemLine}
        onBack={() => show({ kind: "services" })}
        onSave={(apiKey) =>
          run({ label: "Connecting" }, screen.provider, async () => {
            await cloud.saveKey(screen.provider, apiKey);
            const account = await readAccount(cloud, screen.provider);
            setAccounts((current) => ({ ...current, [screen.provider]: account }));
            setAdded(screen.provider);
            const empty = account.boxes.length === 0 && !account.error;
            setScreen(empty ? { kind: "new", provider: screen.provider } : { kind: "list" });
          })
        }
      />
    );
  }

  if (connected.length === 0 && loading.length > 0) {
    return (
      <div className="dialog-body">
        <SettingsSkeleton label="Loading your sandboxes and servers" surface="list" count={3} icon />
      </div>
    );
  }

  const wanted = query.trim().toLowerCase();

  if (screen.kind === "services" || connected.length === 0) {
    const serviceRank = (provider: CloudProviderId) =>
      connected.includes(provider) ? 0 : provider === RECOMMENDED_SANDBOX ? 1 : 2;
    const groups = GROUPS.map((group) => ({
      ...group,
      providers: PROVIDERS.filter((provider) => {
        const plan = CLOUD_PROVIDER_PLANS[provider];
        return plan.kind === group.kind && plan.displayName.toLowerCase().includes(wanted);
      }).sort((a, b) => serviceRank(a) - serviceRank(b)),
    })).filter((group) => group.providers.length > 0);
    return (
      <>
        <div className="dialog-body cloud-pane">
          <div className="cloud-head">
            <span className="cloud-head-title">{connected.length > 0 ? "API keys" : "Choose a service"}</span>
            <span className="cloud-head-count">{PROVIDERS.length}</span>
            <span className="cloud-spacer" />
            <SearchBox label="Search services" value={query} onChange={setQuery} />
          </div>
          {connected.length === 0 && !wanted ? (
            <p className="machine-note">
              Not sure? Pick {CLOUD_PROVIDER_PLANS[RECOMMENDED_SANDBOX].displayName}. Its standard machine has 4 vCPU
              and 8 GiB of memory, which suits most projects, and ZLI can keep it awake while an agent works.
            </p>
          ) : null}
          <div className="cloud-groups">
            {groups.map(({ kind, title, providers }) => (
              <section key={kind} className="cloud-group">
                <h3 className="cloud-group-title">{title}</h3>
                <ul className="forge-list cloud-list" aria-label={title}>
                  {providers.map((provider) => (
                    <ServiceRow
                      key={provider}
                      provider={provider}
                      account={accounts[provider]}
                      disabled={work !== undefined}
                      onKey={() => show({ kind: "key", provider })}
                      onRemove={() =>
                        void run({ label: "Removing" }, provider, async () => {
                          await cloud.clearKey(provider);
                          await load(provider);
                        })
                      }
                    />
                  ))}
                </ul>
              </section>
            ))}
            {groups.length === 0 ? <p className="cloud-empty">No service matches “{query.trim()}”.</p> : null}
          </div>
          {problemLine}
        </div>
        <div className="dialog-footer">
          {connected.length > 0 ? (
            <Button onClick={() => show({ kind: "list" })}>Back</Button>
          ) : (
            <Button onClick={onClose}>Cancel</Button>
          )}
        </div>
      </>
    );
  }

  if (screen.kind === "new") {
    return (
      <NewSandboxForm
        accounts={accounts}
        setups={setups}
        providers={connected}
        first={screen.provider}
        added={added}
        busy={work !== undefined}
        problem={problemLine}
        onBack={() => show({ kind: "list" })}
        onCreate={(provider, name, repo) =>
          run({ label: "Creating" }, provider, async () => {
            setAdded(undefined);
            const created = await cloud.create({ provider, ...(name ? { name } : {}), consentConfirmed: true });
            await startSetup(created, repo);
            await finish(created);
            if (created.problem) setProblem(created.problem);
          })
        }
      />
    );
  }

  const boxes = connected.flatMap((provider) => accounts[provider]?.boxes ?? []).sort(byUse(machineFor));
  const found = wanted
    ? boxes.filter((box) =>
        `${box.name} ${box.remoteId} ${CLOUD_PROVIDER_PLANS[box.provider].displayName}`.toLowerCase().includes(wanted),
      )
    : boxes;
  const full = (view?.machines.filter((entry) => entry.kind !== "local").length ?? 0) >= MAX_REMOTE_MACHINES;

  return (
    <>
      <div className="dialog-body cloud-pane">
        <div className="cloud-head">
          <span className="cloud-head-title">All machines</span>
          <span className="cloud-head-count">{boxes.length}</span>
          <span className="cloud-spacer" />
          {boxes.length >= SEARCH_FROM ? (
            <SearchBox label="Search sandboxes and servers" value={query} onChange={setQuery} />
          ) : null}
          <IconButton
            label="Refresh"
            icon="reload"
            size="sm"
            disabled={work !== undefined}
            onClick={() => void run({ label: "Refreshing" }, undefined, loadAll)}
          />
        </div>
        {connected.map((provider) => {
          const error = accounts[provider]?.error;
          return error ? (
            <div key={provider} className="cloud-account-error" role="alert">
              <Icon name="alert" size={13} />
              <span>
                {error.startsWith(CLOUD_PROVIDER_PLANS[provider].displayName)
                  ? error
                  : `${CLOUD_PROVIDER_PLANS[provider].displayName}: ${error}`}
              </span>
              <Button size="xs" onClick={() => show({ kind: "key", provider })}>
                Replace key
              </Button>
            </div>
          ) : null;
        })}
        {added && boxes.length > 0 ? (
          <p className="machine-note" role="status">
            {CLOUD_PROVIDER_PLANS[added].displayName} is connected. Open a machine below, or create a new one.
          </p>
        ) : null}
        {found.length > 0 ? (
          <ul className="forge-list cloud-list" aria-label="Your sandboxes and servers">
            {found.map((box) => {
              const known = machineFor(box);
              return (
                <SandboxRow
                  key={keyOf(box)}
                  box={box}
                  known={known}
                  working={work?.box === keyOf(box) ? work.label : undefined}
                  disabled={work !== undefined}
                  full={full && !known}
                  onOpen={() => open(box)}
                  actions={() => actions(box)}
                />
              );
            })}
          </ul>
        ) : (
          <p className="cloud-empty">
            {wanted
              ? `Nothing matches “${query.trim()}”.`
              : "You have no cloud machine yet. Create one and ZLI sets it up."}
          </p>
        )}
        {loading.length > 0 ? (
          <p className="machine-note" role="status">
            Still loading {loading.map((provider) => CLOUD_PROVIDER_PLANS[provider].displayName).join(", ")}…
          </p>
        ) : null}
        {full ? (
          <p className="machine-note">
            ZLI remembers {MAX_REMOTE_MACHINES} machines. Remove one in Settings to open another.
          </p>
        ) : null}
        {problemLine}
      </div>
      <div className="dialog-footer">
        <Button variant="ghost" disabled={work !== undefined} onClick={() => show({ kind: "services" })}>
          API keys
        </Button>
        <span className="cloud-spacer" />
        <Button onClick={onClose}>Close</Button>
        <Button
          icon="plus"
          variant={boxes.length === 0 ? "primary" : "secondary"}
          disabled={work !== undefined || full}
          onClick={() => show({ kind: "new" })}
        >
          Create machine
        </Button>
      </div>
    </>
  );
}

function SearchBox({ label, value, onChange }: { label: string; value: string; onChange(value: string): void }) {
  return (
    <label className="cloud-search">
      <Icon name="search" size={14} />
      <input
        type="search"
        value={value}
        aria-label={label}
        placeholder="Search"
        spellCheck={false}
        onChange={(event) => onChange(event.currentTarget.value)}
      />
    </label>
  );
}

function ServiceRow({
  provider,
  account,
  disabled,
  onKey,
  onRemove,
}: {
  provider: CloudProviderId;
  account: Account | undefined;
  disabled: boolean;
  onKey(): void;
  onRemove(): void;
}) {
  const plan = CLOUD_PROVIDER_PLANS[provider];
  const configured = account?.status?.configured === true;
  const detail = !configured ? plan.specsSummary : account.error ? "Needs attention" : countText(account, plan.kind);
  return (
    <li className="forge-row">
      <CloudLogo provider={provider} />
      <div className="forge-copy">
        <span className="forge-name">{plan.displayName}</span>
        <p className="forge-detail" title={detail}>
          {detail}
        </p>
      </div>
      <div className="forge-side">
        {configured ? (
          <>
            <StateText tone={account.error ? "danger" : "success"}>
              {account.error ? "Not working" : "Connected"}
            </StateText>
            <MenuButton
              label={`${plan.displayName} account`}
              size="sm"
              variant="ghost"
              disabled={disabled}
              items={() => [
                { label: "Replace API key", icon: "lock", run: onKey },
                {
                  label: "Remove API key",
                  icon: "trash",
                  tone: "danger",
                  title: `Forgets the key on this computer. Your ${plan.kind === "server" ? "servers" : "sandboxes"} stay as they are.`,
                  run: onRemove,
                },
              ]}
            />
          </>
        ) : (
          <>
            {provider === RECOMMENDED_SANDBOX ? <span className="cloud-pick">Suggested</span> : null}
            <Button size="sm" aria-label={`Connect ${plan.displayName}`} disabled={disabled} onClick={onKey}>
              Connect
            </Button>
          </>
        )}
      </div>
    </li>
  );
}

function SandboxRow({
  box,
  known,
  working,
  disabled,
  full,
  onOpen,
  actions,
}: {
  box: CloudSandboxInfo;
  known: MachineSummary | undefined;
  working: string | undefined;
  disabled: boolean;
  full: boolean;
  onOpen(): void;
  actions(): MenuItem[];
}) {
  const step = known ? machineStatus(known) : undefined;
  const state = STATES[box.state];
  const detail = [CLOUD_PROVIDER_PLANS[box.provider].displayName, formatSpecs(box)].filter(Boolean).join(" · ");
  return (
    <li className="forge-row">
      <CloudLogo provider={box.provider} />
      <div className="forge-copy">
        <span className="forge-name" title={box.remoteId}>
          {box.name}
        </span>
        <p className="forge-detail" title={detail}>
          {detail}
        </p>
      </div>
      <div className="forge-side">
        {working ? (
          <StateText tone="working" busy>
            {step?.busy ? step.text : working}
          </StateText>
        ) : known?.link === "connected" ? (
          <StateText tone="success">Connected</StateText>
        ) : (
          <StateText tone={state.tone}>
            {box.state === "stopped" && CLOUD_PROVIDER_PLANS[box.provider].kind === "server" ? "Off" : state.label}
          </StateText>
        )}
        <Button
          size="sm"
          aria-label={`Open ${box.name}`}
          disabled={disabled || full || box.state === "deleting"}
          onClick={onOpen}
        >
          Open
        </Button>
        {actions().length > 0 ? (
          <MenuButton label={`Actions for ${box.name}`} size="sm" variant="ghost" disabled={disabled} items={actions} />
        ) : null}
      </div>
    </li>
  );
}

function KeyForm({
  provider,
  busy,
  problem,
  onBack,
  onSave,
}: {
  provider: CloudProviderId;
  busy: boolean;
  problem: ReactNode;
  onBack(): void;
  onSave(apiKey: string): Promise<void>;
}) {
  const plan = CLOUD_PROVIDER_PLANS[provider];
  const input = useFocusOnOpen();
  const [apiKey, setApiKey] = useState("");
  const [copied, setCopied] = useState(false);
  const command = plan.keyCommand;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void onSave(apiKey.trim());
  };
  const copy = async (text: string) => {
    await navigator.clipboard.writeText(text).then(
      () => setCopied(true),
      () => undefined,
    );
  };

  return (
    <form onSubmit={submit}>
      <div className="dialog-body cloud-pane">
        <div className="cloud-key-head">
          <CloudLogo provider={provider} size={36} />
          <div className="forge-copy">
            <span className="forge-name">{plan.displayName}</span>
            <p className="forge-detail">{plan.specsSummary}</p>
          </div>
        </div>
        {command ? (
          <div className="cloud-command">
            <span className="field-label">Get a key by running this in a terminal</span>
            <pre>{command}</pre>
            <Button size="xs" icon={copied ? "check" : "copy"} onClick={() => void copy(command)}>
              {copied ? "Copied" : "Copy"}
            </Button>
          </div>
        ) : null}
        <Field
          label={`${plan.displayName} API key`}
          hint={
            plan.keyPrefixHint
              ? `Starts with ${plan.keyPrefixHint.replace("...", "")} and is kept encrypted on this computer.`
              : "Kept encrypted on this computer."
          }
        >
          <input
            ref={input}
            className="input is-mono"
            type="password"
            value={apiKey}
            placeholder={plan.keyPrefixHint}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => setApiKey(event.currentTarget.value)}
          />
        </Field>
        <p className="machine-note">{awakeSummary(provider)}</p>
        {problem}
      </div>
      <div className="dialog-footer">
        <Button variant="ghost" onClick={() => void getBridge()?.app.openExternal?.(plan.keyUrl)}>
          {command ? "Read the docs" : "Get an API key"}
        </Button>
        <span className="cloud-spacer" />
        <Button disabled={busy} onClick={onBack}>
          Back
        </Button>
        <Button type="submit" variant="primary" loading={busy} disabled={!apiKey.trim()}>
          Connect {plan.displayName}
        </Button>
      </div>
    </form>
  );
}

function NewSandboxForm({
  accounts,
  setups,
  providers,
  first,
  added,
  busy,
  problem,
  onBack,
  onCreate,
}: {
  accounts: Accounts;
  setups: readonly SandboxSetup[];
  providers: readonly CloudProviderId[];
  /** The service to start on, such as the one whose key was just saved. */
  first: CloudProviderId | undefined;
  added: CloudProviderId | undefined;
  busy: boolean;
  problem: ReactNode;
  onBack(): void;
  onCreate(provider: CloudProviderId, name: string, repo: string | undefined): Promise<void>;
}) {
  const [picked, setPicked] = useState<CloudProviderId | undefined>(first);
  const [repo, setRepo] = useState("");
  const input = useFocusOnOpen();
  const [name, setName] = useState("");
  // Start on a service that works and has room left, so the first press works.
  const provider =
    picked ??
    providers.find((entry) => !accounts[entry]?.error && limitReached(accounts[entry]) === undefined) ??
    providers[0] ??
    "instabox";
  const plan = CLOUD_PROVIDER_PLANS[provider];
  const limit = limitReached(accounts[provider]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void onCreate(provider, name.trim(), plan.kind === "sandbox" && repo ? repo : undefined);
  };

  return (
    <form onSubmit={submit}>
      <div className="dialog-body cloud-pane">
        {added && !busy ? (
          <p className="machine-note" role="status">
            {CLOUD_PROVIDER_PLANS[added].displayName} is connected. Now create your first machine.
          </p>
        ) : null}
        {providers.length > 1 ? (
          <Field label="Service">
            <Select<CloudProviderId>
              label="Service"
              value={provider}
              options={providers.map((value) => ({
                value,
                label: CLOUD_PROVIDER_PLANS[value].displayName,
                icon: <CloudLogo provider={value} size={16} />,
              }))}
              onChange={setPicked}
              disabled={busy}
            />
          </Field>
        ) : null}
        <Field label="Name" hint="Optional.">
          <input
            ref={input}
            className="input is-mono"
            value={name}
            maxLength={60}
            placeholder="devbox"
            spellCheck={false}
            autoComplete="off"
            onChange={(event) => setName(event.currentTarget.value)}
          />
        </Field>
        <p className="machine-note">
          {plan.specsSummary}. {plan.idleSummary}
        </p>
        <p className="machine-note">{awakeSummary(provider)}</p>
        {setups.length > 0 && plan.kind === "sandbox" ? (
          <Field
            label="Project"
            hint={
              repo
                ? "ZLI runs this project's saved setup as soon as the sandbox starts."
                : "You pick one after it starts."
            }
          >
            <Select
              label="Project"
              value={repo}
              options={[
                { value: "", label: "Choose later" },
                ...setups.map((setup) => ({ value: setup.repo, label: setup.repo })),
              ]}
              onChange={setRepo}
              disabled={busy}
            />
          </Field>
        ) : null}
        {limit ? (
          <p className="machine-note">
            {plan.displayName} does not allow more than {limit} {limit === 1 ? "sandbox" : "sandboxes"} on your account.
            Delete one to make another.
          </p>
        ) : null}
        {provider === "sprites" ? (
          <p className="machine-note">
            New Sprites accounts use Sprites 2, which ZLI cannot connect to yet. Pick another service for now.
          </p>
        ) : null}
        {busy ? (
          <p className="machine-note" role="status">
            Creating on {plan.displayName}. This can take a few minutes. You can close this window, and ZLI keeps
            working.
          </p>
        ) : null}
        {problem}
      </div>
      <div className="dialog-footer">
        <Button disabled={busy} onClick={onBack}>
          Back
        </Button>
        <Button type="submit" variant="primary" loading={busy} disabled={limit !== undefined}>
          Create on {plan.displayName}
        </Button>
      </div>
    </form>
  );
}

async function readAccount(cloud: Cloud, provider: CloudProviderId): Promise<Account> {
  let status: CloudProviderStatus | undefined;
  try {
    status = await cloud.status(provider);
    if (!status.configured) return { status, boxes: [] };
    if (status.error) return { status, boxes: [], error: status.error };
    return { status, boxes: await cloud.list(provider) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { status: status ?? { provider, configured: false, apiUrl: "" }, boxes: [], error: message };
  }
}

/** The account's limit once it is used up, otherwise undefined. */
function limitReached(account: Account | undefined): number | undefined {
  const limit = account?.status?.usage?.limit;
  return limit !== undefined && account && account.boxes.length >= limit ? limit : undefined;
}

function countText(account: Account, kind: "sandbox" | "server"): string {
  const count = account.boxes.length;
  return `${count} ${kind === "server" ? (count === 1 ? "server" : "servers") : count === 1 ? "sandbox" : "sandboxes"}`;
}

function useFocusOnOpen() {
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);
  return input;
}

function keyOf(box: CloudSandboxInfo): string {
  return `${box.provider}:${box.remoteId}`;
}

/** Connected first, then running, then the rest, each by name. */
function byUse(machineFor: (box: CloudSandboxInfo) => MachineSummary | undefined) {
  const rank = (box: CloudSandboxInfo) =>
    machineFor(box)?.link === "connected" ? 0 : box.state === "running" ? 1 : box.state === "deleting" ? 3 : 2;
  return (a: CloudSandboxInfo, b: CloudSandboxInfo) => rank(a) - rank(b) || a.name.localeCompare(b.name);
}

function formatSpecs(box: CloudSandboxInfo): string {
  return [box.specs?.vcpus ? `${box.specs.vcpus} vCPU` : "", box.specs?.memGiB ? `${box.specs.memGiB} GiB RAM` : ""]
    .filter(Boolean)
    .join(", ");
}

const STATES: Record<CloudSandboxInfo["state"], { label: string; tone: BadgeTone }> = {
  running: { label: "Running", tone: "success" },
  paused: { label: "Paused", tone: "quiet" },
  stopped: { label: "Stopped", tone: "quiet" },
  creating: { label: "Starting", tone: "working" },
  deleting: { label: "Deleting", tone: "neutral" },
  error: { label: "Error", tone: "danger" },
  unknown: { label: "Unknown", tone: "neutral" },
};
