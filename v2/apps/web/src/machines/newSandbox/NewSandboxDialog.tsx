import {
  CLOUD_PROVIDER_PLANS,
  CloudProviderId,
  type CloudProviderStatus,
  RECOMMENDED_SANDBOX,
  SANDBOX_AGENT_SIGN_INS,
  type SandboxAgent,
  type SandboxConnections,
  type SandboxPlan,
  sandboxAgentOf,
  type WorktreeId,
} from "@zli-v2/contracts";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";

import { openExternalLink } from "../../review/links.js";
import { getBridge } from "../../runtime/bridge.js";
import { Button, IconButton } from "../../ui/Button.js";
import { Dialog } from "../../ui/Dialog.js";
import { Field, Select } from "../../ui/Field.js";
import { Icon } from "../../ui/Icon.js";
import { LoadingState } from "../../ui/Pane.js";
import {
  type CloudApi,
  messageOf,
  readNeeds,
  type SandboxApi,
  type SandboxNeeds,
  setSignsInThere,
  signsInThere,
} from "./newSandbox.js";
import { draftOfPlan, type ProjectDraft, type ProjectProblem, readProjectDraft } from "./projectForm.js";
import "../setup/setup.css";
import "./newSandbox.css";

const GITHUB_TOKEN_PAGE = "https://github.com/settings/personal-access-tokens/new";
const SANDBOXES = CloudProviderId.options.filter((id) => CLOUD_PROVIDER_PLANS[id].kind === "sandbox");

type Target = {
  /** The folder whose setup is asked for. Without one only the sign-ins are. */
  folder?: WorktreeId | undefined;
  projectName?: string | undefined;
  /** The agent the chat is set to, or the first one to offer. */
  provider: string;
  agentName: string;
};

/**
 * Everything a new sandbox needs, in one form: the service, the agent's sign-in, GitHub, and the project's setup as
 * ZLI worked it out. Filled in once; later sandboxes start without it.
 */
export function NewSandboxDialog({
  sandbox,
  cloud,
  target,
  onSaved,
  onClose,
}: {
  sandbox: SandboxApi;
  cloud: CloudApi;
  target: Target;
  onSaved(): void;
  onClose(): void;
}) {
  const [needs, setNeeds] = useState<SandboxNeeds>();
  const [failed, setFailed] = useState<string>();
  const { folder } = target;
  const load = useCallback(() => {
    setFailed(undefined);
    readNeeds(sandbox, cloud, folder).then(setNeeds, (error: unknown) => setFailed(messageOf(error)));
  }, [sandbox, cloud, folder]);
  useEffect(load, [load]);
  return (
    <Dialog
      label="New sandbox settings"
      title="New sandbox settings"
      subtitle={
        folder
          ? "Fill this in once. After that, a new chat starts its own sandbox when you press Send."
          : "Every new sandbox gets what you save here."
      }
      size="lg"
      stacked
      onClose={onClose}
    >
      {needs ? (
        <NeedsForm sandbox={sandbox} cloud={cloud} target={target} needs={needs} onSaved={onSaved} onClose={onClose} />
      ) : (
        <div className="dialog-body">
          {failed ? (
            <div className="setup-failed" role="alert">
              <span>{failed}</span>
              <Button size="sm" onClick={load}>
                Try again
              </Button>
            </div>
          ) : (
            <LoadingState label="Reading the project and saved sign-ins" />
          )}
        </div>
      )}
    </Dialog>
  );
}

type Problem = { at: "service" | "agent" | "github" | "project"; message: string };

function NeedsForm({
  sandbox,
  cloud,
  target,
  needs,
  onSaved,
  onClose,
}: {
  sandbox: SandboxApi;
  cloud: CloudApi;
  target: Target;
  needs: SandboxNeeds;
  onSaved(): void;
  onClose(): void;
}) {
  const [connections, setConnections] = useState<SandboxConnections>(needs.connections);
  const [service, setService] = useState<CloudProviderId>(needs.connections.provider ?? RECOMMENDED_SANDBOX);
  const [status, setStatus] = useState<CloudProviderStatus | undefined>(needs.status);
  const [apiKey, setApiKey] = useState("");
  const [agent, setAgent] = useState<SandboxAgent | undefined>(sandboxAgentOf(target.provider));
  const [signIn, setSignIn] = useState("");
  const [there, setThere] = useState(() => signsInThere(target.provider));
  const [gitHub, setGitHub] = useState("");
  const [project, setProject] = useState<ProjectDraft | undefined>(() => needs.plan && draftOfPlan(needs.plan));
  const [projectProblem, setProjectProblem] = useState<ProjectProblem>();
  const [problem, setProblem] = useState<Problem>();
  const [saving, setSaving] = useState(false);
  const { plan } = needs;

  useEffect(() => {
    if (status?.provider === service) return;
    let live = true;
    cloud.status(service).then(
      (next) => live && setStatus(next),
      (error: unknown) => live && setProblem({ at: "service", message: messageOf(error) }),
    );
    return () => {
      live = false;
    };
  }, [cloud, service, status?.provider]);

  const known = status?.provider === service ? status : undefined;
  const savedSignIn = connections.signIns.find((entry) => entry.agent === agent);
  const act = async (at: Problem["at"], work: () => Promise<SandboxConnections>) => {
    setProblem(undefined);
    try {
      setConnections(await work());
      return true;
    } catch (error) {
      setProblem({ at, message: messageOf(error) });
      return false;
    }
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    const read = project && readProjectDraft(project);
    if (read && "problem" in read) return setProjectProblem(read.problem);
    if (!known?.configured && !apiKey.trim())
      return setProblem({
        at: "service",
        message: `Paste your ${CLOUD_PROVIDER_PLANS[service].displayName} API key to go on.`,
      });
    if (target.folder && agent && !savedSignIn && !signIn.trim() && !there)
      return setProblem({ at: "agent", message: "Paste a sign-in, or choose to sign in on each sandbox." });
    setSaving(true);
    try {
      const steps: [Problem["at"], () => Promise<SandboxConnections>][] = [];
      if (apiKey.trim())
        steps.push([
          "service",
          async () => {
            const next = await cloud.saveKey(service, apiKey.trim());
            setStatus(next);
            if (!next.configured) throw new Error(next.error ?? "The key was not accepted.");
            setApiKey("");
            return sandbox.connections();
          },
        ]);
      steps.push(["service", () => sandbox.setProvider(service)]);
      if (agent && signIn.trim())
        steps.push([
          "agent",
          async () => {
            const next = await sandbox.saveSignIn({ agent, secret: signIn.trim() });
            setSignIn("");
            return next;
          },
        ]);
      if (gitHub.trim())
        steps.push([
          "github",
          async () => {
            const next = await sandbox.saveGitHub(gitHub.trim());
            setGitHub("");
            return next;
          },
        ]);
      const { folder } = target;
      if (folder && read)
        steps.push([
          "project",
          async () => {
            await sandbox.savePlan({ worktreeId: folder, setup: read.setup });
            return sandbox.connections();
          },
        ]);
      for (const [at, work] of steps) if (!(await act(at, work))) return;
      if (target.folder && agent) setSignsInThere(target.provider, there);
      onSaved();
    } finally {
      setSaving(false);
    }
  };

  const errorAt = (at: Problem["at"]) =>
    problem?.at === at ? (
      <p className="setup-problem" role="alert">
        {problem.message}
      </p>
    ) : null;
  const link = (url: string, at: Problem["at"], label: string) => (
    <Button
      size="xs"
      variant="ghost"
      icon="externalLink"
      onClick={() => void openExternalLink(getBridge(), url).then((message) => message && setProblem({ at, message }))}
    >
      {label}
    </Button>
  );
  const servicePlan = CLOUD_PROVIDER_PLANS[service];

  return (
    <form className="setup-form" noValidate onSubmit={(event) => void save(event)}>
      <div className="dialog-body">
        <section className="setup-section" aria-label="Service">
          <Field label="Service" hint={`${servicePlan.specsSummary}. ${servicePlan.idleSummary}`}>
            <Select
              label="Service"
              value={service}
              options={SANDBOXES.map((id) => ({ value: id, label: CLOUD_PROVIDER_PLANS[id].displayName }))}
              disabled={saving}
              onChange={(next) => {
                setService(next);
                setApiKey("");
                setProblem(undefined);
              }}
            />
          </Field>
          {known?.configured ? (
            <Saved text={`API key saved${known.keyHint ? `, ${known.keyHint}` : ""}`} />
          ) : known ? (
            <>
              {servicePlan.keyCommand ? <Command text={servicePlan.keyCommand} /> : null}
              <Field label={`${servicePlan.displayName} API key`} hint="Kept encrypted on this computer.">
                <input
                  className="input setup-mono"
                  type="password"
                  autoComplete="off"
                  placeholder={servicePlan.keyPrefixHint}
                  value={apiKey}
                  onChange={(event) => setApiKey(event.target.value)}
                />
              </Field>
              <div className="setup-links">
                {link(servicePlan.keyUrl, "service", servicePlan.keyCommand ? "Read the docs" : "Get an API key")}
              </div>
            </>
          ) : problem?.at === "service" ? null : (
            <p className="machine-note" role="status">
              Checking for a saved key
            </p>
          )}
          {errorAt("service")}
        </section>

        <section className="setup-section" aria-label="Agent sign-in">
          {target.folder ? null : (
            <Field label="Agent">
              <Select
                label="Agent"
                value={agent ?? "claude-code"}
                options={(Object.keys(SANDBOX_AGENT_SIGN_INS) as SandboxAgent[]).map((id) => ({
                  value: id,
                  label: SANDBOX_AGENT_SIGN_INS[id].name,
                }))}
                disabled={saving}
                onChange={(next) => {
                  setAgent(next);
                  setSignIn("");
                }}
              />
            </Field>
          )}
          {agent ? (
            savedSignIn ? (
              <>
                <h3 className="setup-heading">{SANDBOX_AGENT_SIGN_INS[agent].name} sign-in</h3>
                <Saved
                  text={`Saved, ${savedSignIn.hint}`}
                  action="Remove"
                  onAction={() => void act("agent", () => sandbox.removeSignIn(agent))}
                />
              </>
            ) : (
              <>
                {SANDBOX_AGENT_SIGN_INS[agent].command && !there ? (
                  <Command text={SANDBOX_AGENT_SIGN_INS[agent].command} />
                ) : null}
                <Field
                  label={`${SANDBOX_AGENT_SIGN_INS[agent].name} sign-in`}
                  hint={`${SANDBOX_AGENT_SIGN_INS[agent].asks}. Every new sandbox with this agent gets it, and anything that runs there can read it.`}
                >
                  <input
                    className="input setup-mono"
                    type="password"
                    autoComplete="off"
                    disabled={there}
                    value={signIn}
                    onChange={(event) => {
                      setSignIn(event.target.value);
                      if (problem?.at === "agent") setProblem(undefined);
                    }}
                  />
                </Field>
                {SANDBOX_AGENT_SIGN_INS[agent].keyUrl && !there ? (
                  <div className="setup-links">
                    {link(SANDBOX_AGENT_SIGN_INS[agent].keyUrl, "agent", "Get an API key")}
                  </div>
                ) : null}
                {target.folder ? (
                  <label className="setup-consent">
                    <input
                      type="checkbox"
                      checked={there}
                      onChange={(event) => {
                        setThere(event.target.checked);
                        setSignIn("");
                        setProblem(undefined);
                      }}
                    />
                    <span>I'll sign in on each sandbox myself</span>
                  </label>
                ) : null}
              </>
            )
          ) : (
            <>
              <h3 className="setup-heading">{target.agentName} sign-in</h3>
              <p className="machine-note">
                ZLI cannot save a sign-in for {target.agentName}. When the sandbox is up, open it and sign in there.
                Your message waits in the box.
              </p>
            </>
          )}
          {errorAt("agent")}
        </section>

        {plan && !plan.repo ? null : (
          <section className="setup-section" aria-label="GitHub">
            {connections.github ? (
              <>
                <h3 className="setup-heading">GitHub</h3>
                <Saved
                  text={`Signed in as ${connections.github.login}, ${connections.github.hint}`}
                  action="Remove"
                  onAction={() => void act("github", () => sandbox.saveGitHub())}
                />
              </>
            ) : (
              <>
                <Field
                  label="GitHub token (optional)"
                  hint="Lets the agent push. Use a fine-grained token, choose the repositories, and allow Contents and Pull requests. Every new sandbox gets it."
                >
                  <input
                    className="input setup-mono"
                    type="password"
                    autoComplete="off"
                    placeholder="github_pat_..."
                    value={gitHub}
                    onChange={(event) => setGitHub(event.target.value)}
                  />
                </Field>
                <div className="setup-links">{link(GITHUB_TOKEN_PAGE, "github", "Make a token on GitHub")}</div>
              </>
            )}
            {errorAt("github")}
          </section>
        )}

        {plan && project ? (
          <ProjectSection
            name={target.projectName}
            plan={plan}
            draft={project}
            problem={projectProblem}
            onChange={(next) => {
              setProject(next);
              setProjectProblem(undefined);
            }}
          />
        ) : null}
        {errorAt("project")}
      </div>
      <div className="dialog-footer">
        <span className="dialog-footer-note">
          {plan && !plan.repo ? "This project has no GitHub address, so its setup is kept until you close ZLI." : null}
        </span>
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" loading={saving}>
          Save
        </Button>
      </div>
    </form>
  );
}

function Saved({ text, action, onAction }: { text: string; action?: string; onAction?(): void }) {
  return (
    <div className="setup-done">
      <Icon name="check" size={14} />
      <span className="sandbox-saved-text">{text}</span>
      {action ? (
        <Button size="sm" variant="ghost" onClick={onAction}>
          {action}
        </Button>
      ) : null}
    </div>
  );
}

function Command({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="sandbox-command">
      <span className="field-label">Run this in a terminal, then paste what it prints</span>
      <div className="sandbox-command-line">
        <code>{text}</code>
        <Button
          size="xs"
          icon={copied ? "check" : "copy"}
          onClick={() =>
            void navigator.clipboard.writeText(text).then(
              () => setCopied(true),
              () => undefined,
            )
          }
        >
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
    </div>
  );
}

function ProjectSection({
  name,
  plan,
  draft,
  problem,
  onChange,
}: {
  name: string | undefined;
  plan: SandboxPlan;
  draft: ProjectDraft;
  problem: ProjectProblem | undefined;
  onChange(draft: ProjectDraft): void;
}) {
  const nextKey = useRef(draft.secrets.length);
  const { reasons, ownSetup } = plan.suggestion;
  const errorFor = (field: ProjectProblem["field"]) =>
    problem?.field === field ? (
      <p className="setup-problem" role="alert">
        {problem.message}
      </p>
    ) : null;
  return (
    <section className="setup-section sandbox-project" aria-label="Project setup">
      <h3 className="setup-heading">Setup for {name ?? "this project"}</h3>
      {reasons.length > 0 ? (
        <ul className="sandbox-reasons" aria-label="What ZLI found in the project">
          {reasons.map(({ file, means }) => (
            <li key={file}>
              <code>{file}</code>
              <span>{means}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="machine-note">
          ZLI found no lockfile or setup file it knows. Add commands if the project needs any.
        </p>
      )}
      {plan.setup ? (
        <p className="machine-note">
          {plan.setup.worked ? "This setup ran to the end on a sandbox." : "This setup has not run to the end yet."}
        </p>
      ) : null}
      <div>
        <Field
          label={ownSetup ? "More commands" : "Commands"}
          hint={
            ownSetup
              ? "Run after the ones in zli.json. One per line, in the project folder."
              : "One per line. They run in the project folder, in order."
          }
        >
          <textarea
            className="textarea setup-mono"
            rows={Math.min(6, Math.max(2, draft.commands.split("\n").length))}
            spellCheck={false}
            value={draft.commands}
            onChange={(event) => onChange({ ...draft, commands: event.target.value })}
          />
        </Field>
        {errorFor("commands")}
      </div>
      <div>
        <Field label="System packages" hint="Separated by spaces.">
          <input
            className="input setup-mono"
            spellCheck={false}
            value={draft.packages}
            onChange={(event) => onChange({ ...draft, packages: event.target.value })}
          />
        </Field>
        {errorFor("packages")}
      </div>
      <fieldset className="setup-secrets">
        <legend className="field-label">Secrets</legend>
        {draft.secrets.map((row, index) => {
          const label = row.name || `secret ${index + 1}`;
          const edit = (patch: Partial<typeof row>) =>
            onChange({
              ...draft,
              secrets: draft.secrets.map((other) => (other.key === row.key ? { ...other, ...patch } : other)),
            });
          return (
            <div key={row.key} className="setup-secret">
              <input
                className="input setup-mono"
                aria-label={`Name of secret ${index + 1}`}
                spellCheck={false}
                autoComplete="off"
                value={row.name}
                onChange={(event) =>
                  edit({ name: event.target.value, saved: false, inEnvFile: false, fromEnvFile: false })
                }
              />
              <input
                className="input setup-mono"
                type="password"
                aria-label={`Value of ${label}`}
                placeholder={row.fromEnvFile ? "From .env" : row.saved ? "Saved" : "Left out when empty"}
                autoComplete="off"
                disabled={row.fromEnvFile}
                value={row.value}
                onChange={(event) => edit({ value: event.target.value })}
              />
              <IconButton
                label={`Remove ${label}`}
                icon="x"
                size="sm"
                onClick={() => onChange({ ...draft, secrets: draft.secrets.filter(({ key }) => key !== row.key) })}
              />
              {row.inEnvFile ? (
                <label className="setup-consent sandbox-env">
                  <input
                    type="checkbox"
                    checked={row.fromEnvFile}
                    onChange={(event) => edit({ fromEnvFile: event.target.checked, value: "" })}
                  />
                  <span>Use the value from .env on this computer</span>
                </label>
              ) : null}
            </div>
          );
        })}
        <Button
          size="sm"
          icon="plus"
          onClick={() => {
            const key = nextKey.current;
            nextKey.current += 1;
            const added = { key, name: "", value: "", saved: false, inEnvFile: false, fromEnvFile: false };
            onChange({ ...draft, secrets: [...draft.secrets, added] });
          }}
        >
          Add secret
        </Button>
        <span className="field-hint">Kept encrypted here and sent to the sandbox. Agents there can read them.</span>
        {errorFor("secrets")}
      </fieldset>
    </section>
  );
}
