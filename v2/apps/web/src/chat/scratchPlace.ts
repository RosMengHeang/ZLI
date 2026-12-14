import { createContext } from "react";

/** The folder chats without a project run in, offered as No project wherever a new chat picks its folder. */
export type ScratchPlace = {
  /** The scratch folder's project, once it has been added. */
  projectId: string | undefined;
  /** Adds the scratch folder as a project, if it is not one yet. Its id, or undefined when it could not. */
  add(): Promise<string | undefined>;
};

/** Absent outside the desktop app, where there is no scratch folder. */
export const ScratchPlaceContext = createContext<ScratchPlace | undefined>(undefined);

/** What a chat in the scratch folder shows instead of the folder's name. */
export const NO_PROJECT = "No project";
