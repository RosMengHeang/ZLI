import { isEnvFile, type MachineSummary, type MoveProjectIdentity, type MoveTarget } from "@zli-v2/contracts";
import type { ReactNode } from "react";

import { FormSection } from "../../ui/Choice.js";
import { Select } from "../../ui/Field.js";
import { Icon } from "../../ui/Icon.js";

/** The project choice that makes it there from the package. */
export const NEW_PROJECT = "new";

export function Problem({ children }: { children: ReactNode }) {
  return (
    <div className="move-problem" role="alert">
      <Icon name="alert" size={14} />
      <div className="move-problem-copy">{children}</div>
    </div>
  );
}

/** The one project a package can join there, a new one, or undefined when the person has to pick. */
export const firstProject = (target: MoveTarget): string | undefined =>
  target.projects.length > 1 ? undefined : (target.projects[0]?.projectId ?? NEW_PROJECT);

export function ProjectSection({
  label,
  returning = false,
  source,
  target,
  value,
  onChange,
}: {
  label: string;
  returning?: boolean;
  source: MoveProjectIdentity;
  target: MoveTarget;
  value: string | undefined;
  onChange(value: string): void;
}) {
  const { projects } = target;
  if (projects.length > 1)
    return (
      <FormSection label="Project" hint={`${sentence(label)} has this project more than once.`}>
        <Select
          label="Project"
          value={value ?? ""}
          options={[
            ...(value ? [] : [{ value: "", label: "Pick a folder", disabled: true }]),
            ...projects.map((project) => ({
              value: project.projectId as string,
              label: project.path,
            })),
          ]}
          onChange={onChange}
        />
      </FormSection>
    );
  return (
    <FormSection label="Project">
      <p className="form-section-hint">
        {returning
          ? "Goes back to the folder it left when nothing changed there. Otherwise it gets a new worktree and both versions stay."
          : projects[0]
            ? `Joins ${projects[0].name} in ${projects[0].path}. Its files there stay as they are: the chat gets its own worktree.`
            : `${sentence(label)} does not have ${source.name} yet. ZLI makes it in ~/zli-projects.`}
      </p>
    </FormSection>
  );
}

export const nameOfMachine = (entry: MachineSummary) => (entry.kind === "local" ? "this computer" : entry.label);
export const count = (value: number, noun: string) => `${value.toLocaleString()} ${noun}${value === 1 ? "" : "s"}`;
const named = (paths: readonly string[]) =>
  [...paths.slice(0, 3), ...(paths.length > 3 ? [`${paths.length - 3} more`] : [])].join(", ");
/** New files and folders that stay on this machine, for a list of what does. */
export const leftOutText = (paths: readonly string[]) => {
  const secrets = paths.filter(isEnvFile);
  const others = paths.length - secrets.length;
  return [
    ...(secrets.length > 0 ? [`secrets in ${named(secrets)}`] : []),
    ...(others > 0
      ? [`${count(others, "new item")} (too big, a separate Git repository, or a name or path Git cannot read)`]
      : []),
  ];
};
/** Says which .env files go, since Git tracks them. */
export function TrackedSecrets({ paths = [] }: { paths?: readonly string[] | undefined }) {
  if (paths.length === 0) return null;
  return (
    <p className="form-section-hint">
      Git tracks {named(paths)}, so {paths.length === 1 ? "it goes" : "they go"} too, with any secrets inside.
    </p>
  );
}
export const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
export const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
