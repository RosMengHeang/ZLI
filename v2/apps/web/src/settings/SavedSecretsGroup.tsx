import { type RuntimeProjection, type SavedSecret, SecretListResult } from "@zli-v2/contracts";
import { useCallback, useEffect, useState } from "react";

import { makeCommandId } from "../runtime/commandId.js";
import { useRuntime } from "../runtime/RuntimeProvider.js";
import { Button } from "../ui/Button.js";
import { Icon } from "../ui/Icon.js";
import { SettingsGroup, SettingsRow } from "./SettingsLayout.js";

/** The secrets the person gave agents, by name only: nothing here can show a value. */
export function SavedSecretsGroup({ projects }: { projects: RuntimeProjection["projects"] }) {
  const { dispatch } = useRuntime();
  const [saved, setSaved] = useState<SecretListResult>();
  const [removing, setRemoving] = useState<string>();
  const [error, setError] = useState<string>();

  const run = useCallback(
    async (command: Record<string, unknown>) => {
      setError(undefined);
      try {
        const response = await dispatch({ protocolVersion: 1, commandId: makeCommandId(), command });
        if (!response) throw new Error("ZLI's background service didn't answer. Restart ZLI, then try again.");
        if (!response.accepted) throw new Error(response.error.message);
        setSaved(SecretListResult.parse(response.result));
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Saved secrets could not be read.");
      }
    },
    [dispatch],
  );
  useEffect(() => void run({ type: "secrets.list" }), [run]);

  const remove = async (secret: SavedSecret) => {
    setRemoving(secret.secretId);
    await run({ type: "secrets.remove", secretId: secret.secretId });
    setRemoving(undefined);
  };
  const problem = error ?? saved?.problem;

  return (
    <SettingsGroup
      title="Saved secrets"
      description="Secrets you gave agents when they asked. Agents in the same project can run commands with them."
    >
      {saved?.secrets.map((secret) => (
        <SettingsRow
          key={secret.secretId}
          label={secret.name}
          description={`${projects.find((project) => project.projectId === secret.projectId)?.name ?? "Removed project"}. ${
            secret.expiresAt ? `Expires ${new Date(secret.expiresAt).toLocaleString()}.` : "Kept until you delete it."
          }`}
        >
          <Button
            size="sm"
            aria-label={`Delete ${secret.name}`}
            loading={removing === secret.secretId}
            onClick={() => void remove(secret)}
          >
            Delete
          </Button>
        </SettingsRow>
      ))}
      {saved?.secrets.length === 0 ? <p className="settings-empty">No secrets saved.</p> : null}
      {problem ? (
        <p className="inline-error" role="alert">
          <Icon name="alert" size={13} />
          {problem}
        </p>
      ) : null}
    </SettingsGroup>
  );
}
