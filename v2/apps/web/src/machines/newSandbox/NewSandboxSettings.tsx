import {
  CLOUD_PROVIDER_PLANS,
  COPY_PROVIDERS,
  SANDBOX_AGENT_SIGN_INS,
  type SandboxConnections,
} from "@zli-v2/contracts";
import { useCallback, useEffect, useState } from "react";

import { SettingsGroup, SettingsSkeleton } from "../../settings/SettingsLayout.js";
import { Button } from "../../ui/Button.js";
import { Icon } from "../../ui/Icon.js";
import { ProviderMark } from "../../ui/ProviderMark.js";
import { StateText } from "../../ui/StateText.js";
import { Switch } from "../../ui/Switch.js";
import { CloudLogo } from "../CloudLogo.js";
import { NewSandboxDialog } from "./NewSandboxDialog.js";
import { type CloudApi, messageOf, type SandboxApi, useSandboxStarts } from "./newSandbox.js";

const agentName = (agent: keyof typeof SANDBOX_AGENT_SIGN_INS) => SANDBOX_AGENT_SIGN_INS[agent].name;

/** What every new sandbox gets, saved once: the service, sign-ins, and the copies that make later ones quick. */
export function NewSandboxSettings({ sandbox, cloud }: { sandbox: SandboxApi; cloud: CloudApi }) {
  const [saved, setSaved] = useState<SandboxConnections>();
  const [problem, setProblem] = useState<string>();
  const [open, setOpen] = useState(false);
  const starts = useSandboxStarts(sandbox);
  const load = useCallback(() => {
    sandbox.connections().then(setSaved, (error: unknown) => setProblem(messageOf(error)));
  }, [sandbox]);
  // A start can save a copy while this page is open.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `starts` only says when to read again.
  useEffect(load, [load, starts]);
  const run = (work: () => Promise<SandboxConnections>) => {
    setProblem(undefined);
    work().then(setSaved, (error: unknown) => setProblem(messageOf(error)));
  };
  return (
    <SettingsGroup title="New sandboxes" bare>
      {problem ? (
        <p className="inline-error" role="alert">
          <Icon name="alert" size={13} />
          {problem}
        </p>
      ) : null}
      {!saved ? (
        problem ? null : (
          <SettingsSkeleton label="Reading saved sign-ins" surface="list" count={2} icon />
        )
      ) : (
        <ul className="forge-list machine-list" aria-label="New sandboxes">
          <li className="forge-row">
            {saved.provider ? (
              <CloudLogo provider={saved.provider} />
            ) : (
              <Icon name="globe" size={18} className="machine-settings-icon" />
            )}
            <div className="forge-copy">
              <span className="forge-name">
                {saved.provider ? CLOUD_PROVIDER_PLANS[saved.provider].displayName : "No service picked"}
              </span>
              <p className="forge-detail">
                {saved.provider
                  ? "Pick New sandbox under a new chat to use it"
                  : "Pick where new sandboxes are made, and save the sign-ins they get"}
              </p>
            </div>
            <div className="forge-side">
              <Button size="sm" onClick={() => setOpen(true)}>
                {saved.provider ? "Change" : "Set up"}
              </Button>
            </div>
          </li>
          {saved.signIns.map(({ agent, hint }) => (
            <li className="forge-row" key={agent}>
              <ProviderMark provider={agent} size={18} />
              <div className="forge-copy">
                <span className="forge-name">{agentName(agent)}</span>
                <p className="forge-detail">New sandboxes with this agent get this sign-in</p>
              </div>
              <div className="forge-side">
                <StateText>{hint}</StateText>
                <Button size="sm" onClick={() => run(() => sandbox.removeSignIn(agent))}>
                  Remove
                </Button>
              </div>
            </li>
          ))}
          {saved.github ? (
            <li className="forge-row">
              <Icon name="lock" size={18} className="machine-settings-icon" />
              <div className="forge-copy">
                <span className="forge-name">GitHub, {saved.github.login}</span>
                <p className="forge-detail">Lets agents push from a new sandbox</p>
              </div>
              <div className="forge-side">
                <StateText>{saved.github.hint}</StateText>
                <Button size="sm" onClick={() => run(() => sandbox.saveGitHub())}>
                  Remove
                </Button>
              </div>
            </li>
          ) : null}
          {saved.copies.map((copy) => (
            <li className="forge-row" key={`${copy.provider}/${copy.copyId}`}>
              <CloudLogo provider={copy.provider} />
              <div className="forge-copy">
                <span className="forge-name">Saved sandbox{copy.agent ? ` with ${agentName(copy.agent)}` : ""}</span>
                <p className="forge-detail">
                  Made {new Date(copy.createdAt).toLocaleDateString()}. New ones start from it. It has no code or
                  sign-ins.
                </p>
              </div>
              <div className="forge-side">
                <Button size="sm" onClick={() => run(() => sandbox.deleteCopy(copy))}>
                  Delete
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {saved ? (
        <Switch
          label="Keep a copy of the first sandbox"
          hint={`Later ones start with the agent already installed. Works on ${COPY_PROVIDERS.map((id) => CLOUD_PROVIDER_PLANS[id].displayName).join(", ")}, which may bill for storing it.`}
          checked={saved.keepCopies}
          onChange={(keep) => run(() => sandbox.setKeepCopies(keep))}
        />
      ) : null}
      {open ? (
        <NewSandboxDialog
          sandbox={sandbox}
          cloud={cloud}
          target={{ provider: "claude-code", agentName: agentName("claude-code") }}
          onSaved={() => {
            setOpen(false);
            load();
          }}
          onClose={() => {
            setOpen(false);
            load();
          }}
        />
      ) : null}
    </SettingsGroup>
  );
}
