import type { RuntimeProjection } from "@zli-v2/contracts";
import type { KeyboardEvent, ReactNode, RefObject } from "react";

import { SidebarBuddies } from "../buddies/SidebarBuddies.js";
import {
  type Lines,
  type SidebarCustom,
  type SidebarToolId,
  toolbarLines,
  toolLook,
} from "../settings/sidebarCustom.js";
import { Icon } from "../ui/Icon.js";
import { ariaShortcut, shortcutText } from "../ui/shortcuts.js";

type Props = {
  custom: SidebarCustom;
  projection: RuntimeProjection | undefined;
  hasProjects: boolean;
  searchRef: RefObject<HTMLInputElement | null>;
  query: string;
  onQuery(query: string): void;
  onSearchKeyDown(event: KeyboardEvent<HTMLInputElement>): void;
  newAgentShortcut: string | undefined;
  onNewAgent(): void;
  onOpenProject(): void;
  onOpenBuddies?: ((buddyId?: string) => void) | undefined;
  activeBuddyId?: string | undefined;
  onOpenPullRequests?: (() => void) | undefined;
  pullRequestsOpen: boolean;
  openPullRequests: number;
};

/** The lines that show. Before the first project, New chat and Add project always do: they are the way in. */
export function shownTools(custom: SidebarCustom, hasProjects: boolean): Lines<SidebarToolId> {
  const lines = toolbarLines(custom);
  if (hasProjects) return lines;
  return [["new", "add"], ...(lines.some((line) => line.includes("buddies")) ? [["buddies"] as const] : [])];
}

/**
 * The menu at the top of the sidebar, on the lines picked in Settings. The long button on a
 * line shows its name; the others are icons.
 */
export function SidebarToolbar({
  custom,
  projection,
  hasProjects,
  searchRef,
  query,
  onQuery,
  onSearchKeyDown,
  newAgentShortcut,
  onNewAgent,
  onOpenProject,
  onOpenBuddies,
  activeBuddyId,
  onOpenPullRequests,
  pullRequestsOpen,
  openPullRequests,
}: Props) {
  const lines = shownTools(custom, hasProjects)
    .map((line) => line.filter((id) => (id !== "buddies" || onOpenBuddies) && (id !== "prs" || onOpenPullRequests)))
    .filter((line) => line.length > 0);
  if (lines.length === 0) return null;

  // Before the first project the buttons are the way in, so they keep their names.
  const lookOf = (id: SidebarToolId, line: readonly SidebarToolId[]) => toolLook(hasProjects ? custom : {}, id, line);
  const tool = (id: SidebarToolId, line: readonly SidebarToolId[]): ReactNode => {
    const { box, long: named } = lookOf(id, line);
    const look = `${box ? " is-boxed" : ""}${named ? "" : " is-short"}`;
    if (id === "search")
      return (
        <label
          className={`sidebar-search${look}${query ? " is-searching" : ""}`}
          key={id}
          data-tooltip={named ? undefined : "Search chats"}
        >
          <Icon name="search" size={15} />
          <input
            ref={searchRef}
            type="search"
            placeholder="Search chats"
            aria-label="Find a chat"
            value={query}
            onChange={(event) => onQuery(event.currentTarget.value)}
            onKeyDown={onSearchKeyDown}
          />
        </label>
      );
    if (id === "buddies")
      return onOpenBuddies ? (
        <SidebarBuddies
          key={id}
          projection={projection}
          onOpen={onOpenBuddies}
          active={activeBuddyId}
          icon={!named}
          narrow={line.length > 1}
          look={look}
        />
      ) : null;
    if (id === "prs")
      return (
        <button
          key={id}
          type="button"
          className={`sidebar-nav-item${look}${pullRequestsOpen ? " is-active" : ""}`}
          aria-current={pullRequestsOpen ? "page" : undefined}
          aria-label={named ? undefined : `Pull requests${openPullRequests > 0 ? `, ${openPullRequests} open` : ""}`}
          data-tooltip={named ? undefined : "Pull requests"}
          onClick={onOpenPullRequests}
        >
          <Icon name="pullRequest" size={15} />
          {named ? <span className="sidebar-nav-label">Pull requests</span> : null}
          {openPullRequests > 0 ? <span className="sidebar-nav-count">{openPullRequests}</span> : null}
        </button>
      );
    if (id === "new")
      return (
        <button
          key={id}
          type="button"
          className={`sidebar-nav-item sidebar-new-agent${look}`}
          aria-label="New chat"
          aria-keyshortcuts={newAgentShortcut ? ariaShortcut(newAgentShortcut) : undefined}
          data-tooltip={newAgentShortcut ? `New chat, ${shortcutText(newAgentShortcut)}` : "New chat"}
          // Above, over the logo, so the tip never hides the first chat in the list.
          data-tooltip-side="top"
          onClick={onNewAgent}
        >
          <Icon name="squarePen" size={15} />
          {named ? <span className="sidebar-nav-label">New chat</span> : null}
        </button>
      );
    return (
      <button
        key={id}
        type="button"
        className={`sidebar-nav-item sidebar-add-project${look}`}
        aria-label="Add project"
        data-tooltip="Add project"
        data-tooltip-side="top"
        // It can sit at the sidebar's right edge; a centered tip would spill onto the main pane.
        data-tooltip-align="end"
        onClick={onOpenProject}
      >
        <Icon name="folderPlus" size={15} />
        {named ? <span className="sidebar-nav-label">Add project</span> : null}
      </button>
    );
  };

  return (
    <nav
      className="sidebar-primary sidebar-nav"
      aria-label="Menu"
      onMouseDown={(event) => {
        // An open short search keeps the focus through the press, or it would close and move the button away.
        if ((event.target as HTMLElement).closest("button")) event.preventDefault();
      }}
    >
      {lines.map((line) => {
        const [only] = line;
        const look = only && line.length === 1 && only !== "search" ? lookOf(only, line) : undefined;
        // A long button alone on its line, with no box, is a plain row.
        if (only && look?.long && !look.box) return tool(only, line);
        return (
          <div key={line.join()} className="sidebar-actions">
            {line.map((id) => tool(id, line))}
          </div>
        );
      })}
    </nav>
  );
}
