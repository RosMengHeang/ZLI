import type { ProjectNoteSection } from "@zli-v2/contracts";

export const NOTE_SECTION_HINTS: Record<ProjectNoteSection, string> = {
  architecture: "How the code is laid out and how the parts talk to each other.",
  conventions: "Naming, style and patterns agents should follow here.",
  commands: "How to install, run, build and check the project.",
  files: "Paths an agent should read first.",
  decisions: "What was decided and why, so agents do not reopen it.",
  progress: "What is done so far.",
  problems: "Bugs and traps agents should know about.",
  tests: "Which tests exist, how to run them, and what they cover.",
  tasks: "What is left to do.",
};
