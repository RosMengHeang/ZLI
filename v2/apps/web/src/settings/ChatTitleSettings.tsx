import type { ChatTitleSetting, ListedProviderKind, ProviderDiscovery } from "@zli-v2/contracts";
import { useId } from "react";

import { useSavedAccounts } from "../accounts/accounts.js";
import { agentOff, useOffList } from "../agent/agentsOff.js";
import { listedDiscoveries, providerDisplayName } from "../agent/providers.js";
import { Select } from "../ui/Field.js";
import { ModelMark } from "../ui/ModelMark.js";
import { ProviderMark } from "../ui/ProviderMark.js";
import { useAgentSettings } from "./agentSettings.js";
import { SettingsRow } from "./SettingsLayout.js";

const SAME = "same";
const OFF = "off";
const SMALLEST = "";

/** Who writes the short title a chat gets from its first message. The runtime keeps it, because it asks the agent. */
export function ChatTitleSettings({ providers }: { providers: readonly ProviderDiscovery[] | undefined }) {
  const { state, save } = useAgentSettings();
  const id = useId();
  const off = useOffList();
  const savedAccounts = useSavedAccounts();
  const setting = state.status === "ready" ? state.settings.chatTitles : undefined;
  const picked = setting?.mode === "agent" ? setting : undefined;
  const found = listedDiscoveries(providers).filter((entry) => entry.status === "found");
  // An agent switched off in Providers is not offered, though one picked before still shows.
  const offered = found.filter(
    (entry) => entry.provider === picked?.provider || !agentOff(off, entry.provider, savedAccounts),
  );
  const agent = found.find((entry) => entry.provider === picked?.provider);
  const models = agent?.models ?? [];
  const problem = state.status === "error" ? state.message : state.status === "ready" ? state.saveError : undefined;

  const change = (chatTitles: ChatTitleSetting | undefined) => {
    if (state.status !== "ready") return;
    const { chatTitles: _previous, ...others } = state.settings;
    void save(chatTitles ? { ...others, chatTitles } : others);
  };

  return (
    <>
      <SettingsRow
        label="Chat titles"
        description={
          problem ??
          (setting?.mode === "off"
            ? "New chats are named by the start of your first message."
            : picked
              ? "This agent reads the first message of every new chat to name it, whichever agent the chat uses."
              : "The chat's agent names it from your first message. It uses a small model when the agent has one.")
        }
        descriptionTone={problem ? "warning" : undefined}
        htmlFor={`${id}-agent`}
      >
        <Select<string>
          id={`${id}-agent`}
          label="Chat titles"
          value={setting?.mode === "off" ? OFF : (picked?.provider ?? SAME)}
          disabled={state.status !== "ready"}
          options={[
            { value: SAME, label: "Same agent as the chat" },
            ...offered.map((entry) => ({
              value: entry.provider,
              label: entry.displayName,
              icon: <ProviderMark provider={entry.provider} size={15} />,
            })),
            ...(picked && !agent
              ? [
                  {
                    value: picked.provider,
                    label: `${providerDisplayName(picked.provider, providers)} (not installed)`,
                    icon: <ProviderMark provider={picked.provider} size={15} />,
                  },
                ]
              : []),
            { value: OFF, label: "Off" },
          ]}
          onChange={(value) =>
            change(
              value === SAME
                ? undefined
                : value === OFF
                  ? { mode: "off" }
                  : { mode: "agent", provider: value as ListedProviderKind },
            )
          }
        />
      </SettingsRow>
      {picked && (models.length > 0 || picked.model) ? (
        <SettingsRow
          label="Title model"
          description="Smallest picks the agent's cheapest known model."
          htmlFor={`${id}-model`}
        >
          <Select<string>
            id={`${id}-model`}
            label="Title model"
            value={picked.model ?? SMALLEST}
            options={[
              { value: SMALLEST, label: "Smallest" },
              ...models.map((model) => ({
                value: model.id,
                label: model.label,
                icon: <ModelMark id={model.id} label={model.label} agent={picked.provider} />,
              })),
              ...(picked.model && !models.some((model) => model.id === picked.model)
                ? [{ value: picked.model, label: picked.model }]
                : []),
            ]}
            onChange={(model) =>
              change({ mode: "agent", provider: picked.provider, ...(model === SMALLEST ? {} : { model }) })
            }
          />
        </SettingsRow>
      ) : null}
    </>
  );
}
