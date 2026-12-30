import type { MachineId, MachineSummary, MoveAgentChoice, ProviderDiscovery, WorktreeId } from "@zli-v2/contracts";
import { useState } from "react";

import { type Group, PlaceButton } from "../../chat/WorkspaceBar.js";
import { getBridge } from "../../runtime/bridge.js";
import { isRemoteMachine } from "../../runtime/machine.js";
import { requestSettings } from "../../settings/openSettings.js";
import { Icon } from "../../ui/Icon.js";
import { sharesOnlyProjects } from "../connectMachine.js";
import { MachineIcon } from "../MachineIcon.js";
import { machineStatus } from "../machineStatus.js";
import { useMachineView } from "../useMachineView.js";
import { RunOnDialog } from "./RunOnDialog.js";

/**
 * Where a new chat runs: this computer, or a machine the person added. Picking one opens what goes there.
 * With no machine added there is nothing to pick, so nothing shows; Settings, Machines adds the first one.
 */
export function RunOnButton({
  text,
  folder,
  agent,
  providers,
  onSent,
}: {
  /** What is typed so far, read when the chat opens there. */
  text(): string;
  /** The folder the chat would work in here. */
  folder(): Promise<WorktreeId>;
  agent: MoveAgentChoice;
  /** The agents on this computer, for names the other machine does not have. */
  providers: readonly ProviderDiscovery[] | undefined;
  /** The chat opened on the other machine with the text typed here. */
  onSent(): void;
}) {
  const bridge = getBridge();
  const machine = bridge?.machine;
  const view = useMachineView(machine);
  const [open, setOpen] = useState(false);
  const [to, setTo] = useState<MachineId>();
  const move = machine?.move;
  // A machine's own page sends nothing on, and an older desktop app cannot.
  if (!machine?.frames || !move || isRemoteMachine(bridge)) return null;
  const others = view?.machines.filter((entry) => entry.kind !== "local") ?? [];
  if (others.length === 0) return null;
  const pick = (entry: MachineSummary) => {
    setOpen(false);
    setTo(entry.machineId);
  };
  const groups: Group[] = [
    {
      key: "here",
      options: [{ key: "local", label: "This computer", icon: <Icon name="monitor" size={14} />, current: true }],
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
    {
      key: "add",
      options: [
        {
          key: "add-machine",
          label: "Add a machine",
          detail: "Opens Settings, Machines",
          icon: <Icon name="plus" size={14} />,
          run: () => {
            setOpen(false);
            requestSettings("machines");
          },
        },
      ],
    },
  ];
  return (
    <>
      <PlaceButton
        className="is-machine"
        icon="monitor"
        label="Local"
        title="Runs on this computer"
        menuLabel="Pick where this chat runs"
        open={open}
        enabled
        onOpen={setOpen}
        groups={groups}
        onPick={() => undefined}
      />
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
