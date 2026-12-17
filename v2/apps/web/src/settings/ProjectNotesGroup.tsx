import {
  cleanProjectNotes,
  NOTE_SECTION_LABELS,
  PROJECT_NOTE_MAX,
  PROJECT_NOTE_SECTIONS,
  type ProjectNoteSection,
  type ProjectNotes,
  type ProjectProjection,
  sectionsWithSecrets,
} from "@zli-v2/contracts";
import { useEffect, useMemo, useRef, useState } from "react";

import { NOTE_SECTION_HINTS } from "../chat/projectNotes.js";
import { makeCommandId } from "../runtime/commandId.js";
import { useRuntime } from "../runtime/RuntimeProvider.js";
import { Button } from "../ui/Button.js";
import { Field } from "../ui/Field.js";
import { Icon } from "../ui/Icon.js";
import { SettingsGroup } from "./SettingsLayout.js";

type Draft = Record<ProjectNoteSection, string>;

function draftOf(notes: ProjectNotes | undefined): Draft {
  return Object.fromEntries(PROJECT_NOTE_SECTIONS.map((section) => [section, notes?.[section] ?? ""])) as Draft;
}

function sameNotes(draft: Draft, notes: ProjectNotes | undefined): boolean {
  return PROJECT_NOTE_SECTIONS.every((section) => draft[section].trim() === (notes?.[section] ?? "").trim());
}

/**
 * The project notes: what every agent that starts in this project reads first, whichever agent it is. The
 * person writes them here; agents only read them, and agents in other projects never get them.
 */
export function ProjectNotesGroup({ project }: { project: ProjectProjection }) {
  const { dispatch } = useRuntime();
  const [draft, setDraft] = useState<Draft>(() => draftOf(project.notes));
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string>();
  const saved = project.notes;
  const dirty = !sameNotes(draft, saved);

  const prior = useRef(saved);
  useEffect(() => {
    const before = prior.current;
    prior.current = saved;
    setDraft((current) => (sameNotes(current, before) ? draftOf(saved) : current));
  }, [saved]);

  const secrets = useMemo(() => new Set(sectionsWithSecrets(cleanProjectNotes(draft))), [draft]);

  const save = async () => {
    setSaving(true);
    setProblem(undefined);
    try {
      const response = await dispatch({
        protocolVersion: 1,
        commandId: makeCommandId(),
        command: { type: "project.notes.set", projectId: project.projectId, notes: cleanProjectNotes(draft) },
      });
      if (!response) setProblem("ZLI's background service didn't answer. The notes were not saved.");
      else if (!response.accepted) setProblem(response.error.message);
    } catch (cause) {
      setProblem(cause instanceof Error ? cause.message : "The notes were not saved.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsGroup
      title="Project notes"
      description="Every agent that starts a chat in this project reads these first, whichever agent it is. Agents in other projects never see them. Anything that looks like a password or key is left out of what agents get."
      actions={
        <>
          {dirty ? (
            <Button size="sm" variant="ghost" onClick={() => setDraft(draftOf(saved))} disabled={saving}>
              Discard
            </Button>
          ) : null}
          <Button size="sm" variant="primary" onClick={() => void save()} disabled={!dirty} loading={saving}>
            Save notes
          </Button>
        </>
      }
    >
      <div className="project-notes">
        {PROJECT_NOTE_SECTIONS.map((section) => (
          <Field
            key={section}
            label={NOTE_SECTION_LABELS[section]}
            hint={
              secrets.has(section)
                ? "This looks like it holds a password or key. Agents get it with that value removed."
                : NOTE_SECTION_HINTS[section]
            }
            {...(secrets.has(section) ? { hintTone: "warning" as const } : {})}
          >
            <textarea
              className="textarea project-notes-text"
              rows={section === "architecture" || section === "progress" ? 4 : 2}
              maxLength={PROJECT_NOTE_MAX}
              value={draft[section]}
              onChange={(event) => setDraft((current) => ({ ...current, [section]: event.target.value }))}
            />
          </Field>
        ))}
        <p className="project-notes-meta">
          {saved?.updatedAt
            ? `Last saved ${new Date(saved.updatedAt).toLocaleString()}. Notes can fall behind the code, so agents are told to check files before relying on them.`
            : "No notes yet. Agents start with only what the chat tells them."}
        </p>
        {problem ? (
          <p className="inline-error" role="alert">
            <Icon name="alert" size={13} />
            <span>{problem}</span>
          </p>
        ) : null}
      </div>
    </SettingsGroup>
  );
}
