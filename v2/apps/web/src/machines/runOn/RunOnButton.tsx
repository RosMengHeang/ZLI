import type {
  MachineId,
  MachineSummary,
  MoveAgentChoice,
  NearbyComputer,
  ProviderDiscovery,
  WorktreeId,
} from "@zli-v2/contracts";
import { useState } from "react";

import { type Group, PlaceButton } from "../../chat/WorkspaceBar.js";
import { getBridge } from "../../runtime/bridge.js";
import { isRemoteMachine } from "../../runtime/machine.js";
import { requestSettings } from "../../settings/openSettings.js";
import { Icon } from "../../ui/Icon.js";
import { sharesOnlyProjects } from "../connectMachine.js";
import { MachineIcon } from "../MachineIcon.js";
import { machineStatus } from "../machineStatus.js";
import { AskComputerDialog } from "../nearby/AskComputerDialog.js";
import { askApi, useNearby } from "../nearby/nearby.js";
import { useMachineView } from "../useMachineView.js";
import type { NewSandboxChoice } from "../newSandbox/useNewSandbox.js";
import { RunOnDialog } from "./RunOnDialog.js";

/** Where a new chat runs: this computer, a sandbox made for it, or a machine the person added. */
export function RunOnButton({
  text,
  folder,
  agent,
  providers,
  sandbox,
  onSent,
}: {
  /** What is typed so far, read when the chat opens there. */
  text(): string;
  /** The folder the chat would work in here. */
  folder(): Promise<WorktreeId>;
  agent: MoveAgentChoice;
  /** The agents on this computer, for names the other machine does not have. */
  providers: readonly ProviderDiscovery[] | undefined;
  /** A sandbox made for this chat, when this ZLI can make one. */
  sandbox?: NewSandboxChoice;
  /** The chat opened on the other machine with the text typed here. */
  onSent(): void;
}) {
  const bridge = getBridge();
  const machine = bridge?.machine;
  const view = useMachineView(machine);
  const [open, setOpen] = useState(false);
  const [to, setTo] = useState<MachineId>();
  const move = machine?.move;
  const peer = isRemoteMachine(bridge) ? undefined : askApi(machine?.peer);
  const { found } = useNearby(peer, open);
  const [asking, setAsking] = useState<NearbyComputer>();
  // A machine's own page sends nothing on, and an older desktop app cannot.
  if (!machine?.frames || !move || isRemoteMachine(bridge)) return null;
  const others = view?.machines.filter((entry) => entry.kind !== "local") ?? [];
  const offered = sandbox?.available === true;
  const chosen = offered && sandbox.chosen;
  if (others.length === 0 && !offered) return null;
  const nearby = found?.filter((computer) => !computer.machineId) ?? [];
  const close = (then: () => void) => () => {
    setOpen(false);
    then();
  };
  const pick = (entry: MachineSummary) => {
    setOpen(false);
    setTo(entry.machineId);
  };
  const groups: Group[] = [
    {
      key: "here",
      options: [
        {
          key: "local",
          label: "This computer",
          icon: <Icon name="monitor" size={14} />,
          current: !chosen,
          ...(sandbox ? { run: close(sandbox.leave) } : {}),
        },
        ...(offered
          ? [
              {
                key: "new-sandbox",
                label: "New sandbox",
                detail: "Makes a cloud machine for this chat when you press Send",
                icon: <Icon name="globe" size={14} />,
                current: chosen,
                run: close(sandbox.choose),
              },
            ]
          : []),
      ],
    },
    {
      key: "others",
      options: others.map((entry) => {
        const partial = sharesOnlyProjects(entry);
        const status = machineStatus(entry);
        return {
          key: entry.machineId,
          label: entry.label,
          side: partial ? "Projects only" : status.text,
          detail: partial
            ? "This computer shares only some projects with you. Sending a project there needs full access."
            : status.detail,
          icon: <MachineIcon entry={entry} />,
          disabled: partial,
          run: () => pick(entry),
        };
      }),
    },
    ...(nearby.length > 0
      ? [
          {
            key: "nearby",
            label: "On this network",
            options: nearby.map((computer) => ({
              key: computer.key,
              label: computer.name,
              side: "Connect",
              detail: "Asks this computer to let you in, once",
              icon: <Icon name="monitor" size={14} />,
              run: close(() => setAsking(computer)),
            })),
          },
        ]
      : []),
    {
      key: "add",
      options: [
        ...(offered
          ? [
              {
                key: "sandbox-settings",
                label: "Sandbox settings",
                detail: "Service, sign-ins, and this project's setup",
                icon: <Icon name="settings" size={14} />,
                run: close(sandbox.configure),
              },
            ]
          : []),
        {
          key: "add-machine",
          label: "Add a machine",
          detail: "Opens Settings, Machines",
          icon: <Icon name="plus" size={14} />,
          run: close(() => requestSettings("machines")),
        },
      ],
    },
  ];
  return (
    <>
      <PlaceButton
        className="is-machine"
        icon={chosen ? "globe" : "monitor"}
        label={chosen ? "New sandbox" : "Local"}
        title={chosen ? "Runs on a sandbox made when you press Send" : "Runs on this computer"}
        menuLabel="Pick where this chat runs"
        open={open}
        enabled
        onOpen={setOpen}
        groups={groups}
        onPick={() => undefined}
      />
      {asking && peer ? (
        <AskComputerDialog
          peer={peer}
          computer={asking}
          onConnected={(machineId) => {
            setAsking(undefined);
            setTo(machineId as MachineId);
          }}
          onClose={() => setAsking(undefined)}
        />
      ) : null}
      {to ? (
        <RunOnDialog
          machine={machine}
          move={move}
          to={to}
          folder={folder}
          agent={agent}
          text={text}
          providers={providers}
          onSent={onSent}
          onClose={() => setTo(undefined)}
        />
      ) : null}
    </>
  );
}
