import type { ProjectProjection, WorktreeProjection } from "@zli-v2/contracts";
import { type KeyboardEvent, type ReactNode, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useBranches } from "../review/branches.js";
import { useRuntime } from "../runtime/RuntimeProvider.js";
import type { ChatPlace } from "../sessions/launch.js";
import { scrollMovesAnchor, useAnchoredPlacement } from "../ui/anchoredPopup.js";
import { Icon } from "../ui/Icon.js";
import { NO_PROJECT, ScratchPlaceContext } from "./scratchPlace.js";

type Option = {
  key: string;
  label: string;
  /** Shown on hover, so the row itself stays one line. */
  detail?: string | undefined;
  /** A short word at the row's end, such as whether a machine is connected. */
  side?: string | undefined;
  icon?: ReactNode;
  current?: boolean;
  disabled?: boolean;
  mono?: boolean;
  /** Greyed, for a folder that is not a project yet. */
  quiet?: boolean;
  place?: ChatPlace;
  /** An action in place of a place, such as opening a folder that is not a project yet. */
  run?: () => void;
};

/** `key` tells groups apart, since several of them have no heading. */
export type Group = { key: string; label?: string; options: Option[] };

/** The project's own folder, as opposed to a worktree ZLI made. Only the project's own copy is a checkout. */
const isLocal = (worktree: WorktreeProjection) => worktree.kind === "checkout";

const folderName = (path: string) => path.split(/[\\/]/u).filter(Boolean).at(-1) ?? path;

/**
 * The tab the message box sits on: the folder, whether it is the project's own copy or a worktree, and the
 * branch. Before the first message each part opens a menu that moves the chat to another project, worktree,
 * or branch. The project menu also lists the folders the person's agents worked in before, as the first
 * chat's folder menu does, so the projects added so far are never the only choice. Once the agent has
 * started, the chat stays in its project, but the branch menu still moves it to another branch and the
 * conversation comes along.
 */
export function WorkspaceBar({
  project,
  projects,
  worktree,
  worktrees,
  git,
  onMove,
  onAddFolder,
  isolate = false,
  onIsolateChange,
  started = false,
  machine,
}: {
  project: ProjectProjection | undefined;
  projects: readonly ProjectProjection[];
  worktree: WorktreeProjection;
  worktrees: readonly WorktreeProjection[];
  /** The project is a Git repository, so it has branches. */
  git: boolean;
  onMove?: ((place: ChatPlace) => Promise<string | undefined>) | undefined;
  /**
   * Adds a folder as a project: the given one, or else the one picked in the system folder picker. The
   * project's id, or undefined when nothing was added.
   */
  onAddFolder?: ((path?: string) => Promise<string | undefined>) | undefined;
  /** The chat gets its own worktree when its first message is sent. Nothing is made before then. */
  isolate?: boolean;
  onIsolateChange?: ((isolate: boolean) => void) | undefined;
  /** The chat has messages: only its branch can change, and the move keeps the conversation. */
  started?: boolean;
  /** Which computer the chat runs on, before the folder. */
  machine?: ReactNode;
}) {
  const [open, setOpen] = useState<"folder" | "branch">();
  const [moving, setMoving] = useState(false);
  const [error, setError] = useState<string>();
  const local = isLocal(worktree);
  const scratch = useContext(ScratchPlaceContext);
  const inScratch = scratch?.projectId !== undefined && scratch.projectId === worktree.projectId;
  const folder = inScratch ? NO_PROJECT : (project?.name ?? folderName(worktree.path));
  const barRef = useRef<HTMLDivElement>(null);
  // The part whose menu moved the chat. Its button is plain text while the chat moves, so focus comes back after.
  const [refocus, setRefocus] = useState<"folder" | "branch">();

  useEffect(() => {
    if (moving || !refocus) return;
    setRefocus(undefined);
    const lost = !document.activeElement || document.activeElement === document.body;
    if (lost) barRef.current?.querySelector<HTMLElement>(`button.is-${refocus}`)?.focus();
  }, [moving, refocus]);

  const shift = async (part: "folder" | "branch", work: () => Promise<string | undefined>) => {
    setOpen(undefined);
    setRefocus(part);
    setMoving(true);
    setError(undefined);
    try {
      const failure = await work();
      if (failure) setError(failure);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The chat could not move.");
    } finally {
      setMoving(false);
    }
  };
  const move = (place: ChatPlace) => {
    if (onMove) void shift(place.kind === "project" ? "folder" : "branch", () => onMove(place));
  };
  const folderGroups: Group[] = [
    ...(scratch
      ? [
          {
            key: "scratch",
            options: [
              {
                key: "no-project",
                label: NO_PROJECT,
                detail: "Just ask. The chat runs in a folder of its own, away from your projects",
                icon: <Icon name="scratch" size={14} />,
                current: inScratch,
                run: () => {
                  setOpen(undefined);
                  void shift("folder", async () => {
                    const projectId = await scratch.add();
                    if (!projectId) return "A chat without a project could not start here.";
                    return projectId === worktree.projectId ? undefined : onMove?.({ kind: "project", projectId });
                  });
                },
              },
            ],
          },
        ]
      : []),
    {
      key: "projects",
      options: projects
        .filter((candidate) => candidate.projectId !== scratch?.projectId)
        .map((candidate) => ({
          key: candidate.projectId,
          label: candidate.name,
          detail: candidate.path,
          icon: <Icon name="folder" size={14} />,
          current: candidate.projectId === worktree.projectId,
          place: { kind: "project", projectId: candidate.projectId },
        })),
    },
    ...(onAddFolder
      ? [
          {
            key: "add",
            options: [
              {
                key: "add-folder",
                label: "Open a folder…",
                detail: "Any folder on this computer",
                icon: <Icon name="plus" size={14} />,
                run: () => {
                  setOpen(undefined);
                  void onAddFolder().then((projectId) => {
                    if (projectId && projectId !== worktree.projectId) void move({ kind: "project", projectId });
                  });
                },
              },
            ],
          },
        ]
      : []),
  ];

  return (
    <div ref={barRef} className={`composer-workspace${moving ? " is-moving" : ""}`}>
      {machine}
      <PlaceButton
        className="is-folder"
        icon="folder"
        label={folder}
        title={worktree.path}
        menuLabel="Move this chat to another project"
        menuClassName="folder-menu"
        open={open === "folder"}
        enabled={!!onMove && !started && (projects.length > 1 || !!onAddFolder || !!scratch) && !moving}
        onOpen={(next) => setOpen(next ? "folder" : undefined)}
        groups={folderGroups}
        search="Search projects"
        onPick={move}
      />
      {/* The scratch folder's branch and worktree are ZLI's own bookkeeping, not something to pick. */}
      {inScratch ? null : git ? (
        <BranchButton
          worktree={worktree}
          worktrees={worktrees}
          local={local}
          started={started}
          open={open === "branch"}
          enabled={!!onMove && !moving}
          onOpen={(next) => setOpen(next ? "branch" : undefined)}
          onPick={move}
        />
      ) : !started ? null : (
        <span className="composer-workspace-item is-local" data-tooltip="Local folder">
          <Icon name="monitor" size={14} />
          <span className="composer-workspace-prefix">Local</span>
        </span>
      )}
      {git && local && !inScratch && onIsolateChange ? (
        <label
          className="composer-isolate"
          data-tooltip={
            isolate
              ? "Sending makes a worktree on a new branch, so this chat's changes stay out of your folder"
              : "Give this chat its own worktree when you send the first message"
          }
        >
          <input
            type="checkbox"
            role="switch"
            checked={isolate}
            aria-checked={isolate}
            disabled={moving}
            onChange={(event) => onIsolateChange(event.target.checked)}
          />
          <span className="composer-isolate-track" aria-hidden="true" />
          <span>Worktree</span>
        </label>
      ) : null}
      {moving ? (
        <span className="composer-workspace-note" role="status">
          <span className="spinner" aria-hidden="true" />
          Moving the chat
        </span>
      ) : error ? (
        <span className="composer-workspace-note is-error" role="alert" title={error}>
          <Icon name="alert" size={12} />
          {error}
        </span>
      ) : null}
    </div>
  );
}

function BranchButton({
  worktree,
  worktrees,
  local,
  started,
  open,
  enabled,
  onOpen,
  onPick,
}: {
  worktree: WorktreeProjection;
  worktrees: readonly WorktreeProjection[];
  local: boolean;
  started: boolean;
  open: boolean;
  enabled: boolean;
  onOpen(open: boolean): void;
  onPick(place: ChatPlace): void;
}) {
  const { dispatch } = useRuntime();
  const branchState = useBranches(dispatch, worktree.worktreeId, open);
  const branches = branchState.branches;
  const siblings = worktrees.filter(
    (candidate) =>
      candidate.projectId === worktree.projectId &&
      (candidate.status === "ready" || candidate.worktreeId === worktree.worktreeId),
  );
  const inWorktree = new Map(siblings.map((candidate) => [candidate.branch, candidate]));
  const worktreeOptions: Option[] = siblings.map((candidate) => ({
    key: candidate.worktreeId,
    label: candidate.branch,
    detail: isLocal(candidate) ? "Your own folder" : `Worktree · ${folderName(candidate.path)}`,
    icon: <Icon name={isLocal(candidate) ? "monitor" : "folderTree"} size={14} />,
    current: candidate.worktreeId === worktree.worktreeId,
    mono: true,
    place: { kind: "worktree", worktreeId: candidate.worktreeId },
  }));
  const names = branches
    ? [...new Set([...branches.local, ...branches.remote.filter((name) => !branches.local.includes(name))])]
    : [];
  // Work starts on a new branch from the default one, so the default branch is never opened from this menu.
  const base = branches?.defaultBranch ?? ["main", "master"].find((name) => names.includes(name));
  const freshOptions: Option[] = base
    ? [
        {
          key: `fresh:${base}`,
          label: `New branch from ${base}`,
          detail: branches?.remote.includes(base)
            ? `Starts from origin/${base} in a new worktree`
            : `Starts from ${base} in a new worktree`,
          icon: <Icon name="branch" size={14} />,
          place: { kind: "branch", projectId: worktree.projectId, branch: base, startNew: true },
        },
      ]
    : [];
  const branchOptions: Option[] = names
    .filter((name) => !inWorktree.has(name) && name !== base)
    .map((name) => {
      const elsewhere = branches?.details?.[name]?.worktreePath;
      const remoteOnly = !branches?.local.includes(name);
      return {
        key: `branch:${name}`,
        label: name,
        // Git keeps a branch in one folder, so picking one that is checked out goes to that folder.
        detail: elsewhere
          ? `Checked out in ${folderName(elsewhere)}`
          : remoteOnly
            ? "On origin · opens in a new worktree"
            : "Opens in a new worktree",
        icon: <Icon name={elsewhere ? "folderTree" : remoteOnly ? "globe" : "branch"} size={14} />,
        mono: true,
        place: {
          kind: "branch",
          projectId: worktree.projectId,
          branch: name,
          ...(elsewhere ? { path: elsewhere } : {}),
        },
      };
    });
  const groups: Group[] = [
    { key: "fresh", options: freshOptions },
    { key: "worktrees", options: worktreeOptions },
    { key: "branches", options: branchOptions },
  ];
  const status = branchState.error ?? (!branches && branchState.loading ? "Reading branches" : undefined);

  return (
    <PlaceButton
      className="is-branch"
      // Before the first message the Worktree switch beside this already says where the chat works.
      icon={!local ? "folderTree" : started ? "monitor" : "branch"}
      prefix={local ? "Local" : "Worktree"}
      showPrefix={started || !local}
      branchIcon={started || !local}
      label={worktree.branch}
      title={worktree.path}
      menuLabel={
        started
          ? "Move this chat to another branch, with its conversation"
          : "Move this chat to another branch or worktree"
      }
      open={open}
      enabled={enabled}
      onOpen={onOpen}
      groups={groups}
      search="Search branches"
      status={status}
      onPick={onPick}
    />
  );
}

/** A part of the tab that opens a menu of places, with a filter for long lists such as branches. */
export function PlaceButton({
  className,
  icon,
  prefix,
  showPrefix = true,
  branchIcon = false,
  label,
  title,
  menuLabel,
  menuClassName,
  open,
  enabled,
  onOpen,
  groups,
  search,
  status,
  onPick,
}: {
  className: string;
  icon: "folder" | "monitor" | "folderTree" | "branch" | "globe";
  /** "Local" or "Worktree", shown before the branch. */
  prefix?: string;
  /** Off, the prefix is only in the button's accessible name. */
  showPrefix?: boolean;
  branchIcon?: boolean;
  label: string;
  title: string;
  menuLabel: string;
  /** Extra class for the menu, such as the wider folder menu. */
  menuClassName?: string;
  open: boolean;
  enabled: boolean;
  onOpen(open: boolean): void;
  groups: Group[];
  /** The filter field's placeholder. Without one the menu has no filter. */
  search?: string | undefined;
  status?: string | undefined;
  onPick(place: ChatPlace): void;
}) {
  const [query, setQuery] = useState("");
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const placement = useAnchoredPlacement(open, triggerRef, menuRef, {
    prefer: "above",
    align: "start",
    gap: 6,
    edge: 8,
  });

  const close = (returnFocus: boolean) => {
    onOpen(false);
    setQuery("");
    if (returnFocus) triggerRef.current?.focus();
  };

  const placed = placement !== undefined;
  useLayoutEffect(() => {
    if (!placed) return;
    const target =
      searchRef.current ??
      menuRef.current?.querySelector<HTMLElement>('[aria-selected="true"]') ??
      menuRef.current?.querySelector<HTMLElement>('[role="option"]:not([aria-disabled="true"])');
    target?.focus({ preventScroll: true });
  }, [placed]);

  useEffect(() => {
    if (!open) return;
    const inside = (target: EventTarget | null) =>
      target instanceof Node && (menuRef.current?.contains(target) || triggerRef.current?.contains(target));
    const onPointerDown = (event: PointerEvent) => {
      if (!inside(event.target)) close(false);
    };
    const onScroll = (event: Event) => {
      if (scrollMovesAnchor(event, triggerRef.current)) close(false);
    };
    const onLeave = () => close(false);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onLeave);
    window.addEventListener("blur", onLeave);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onLeave);
      window.removeEventListener("blur", onLeave);
    };
  });

  const needle = query.trim().toLowerCase();
  const shown = groups
    .map((group) => ({
      ...group,
      options: needle ? group.options.filter((option) => option.label.toLowerCase().includes(needle)) : group.options,
    }))
    .filter((group) => group.options.length > 0);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape" || event.key === "Tab") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
      return;
    }
    const items = [
      ...(menuRef.current?.querySelectorAll<HTMLElement>('[role="option"]:not([aria-disabled="true"])') ?? []),
    ];
    if (items.length === 0) return;
    const index = items.indexOf(document.activeElement as HTMLElement);
    let next: HTMLElement | undefined;
    if (event.key === "ArrowDown" || (index >= 0 && event.key === "ArrowRight"))
      next = items[(index + 1) % items.length];
    else if (event.key === "ArrowUp" || (index >= 0 && event.key === "ArrowLeft"))
      next = index <= 0 ? items.at(-1) : items[index - 1];
    else if (event.key === "Enter" && index < 0) next = items[0];
    // In the filter field Home and End move the caret, and letters filter instead of jumping.
    else if (index >= 0 && event.key === "Home") next = items[0];
    else if (index >= 0 && event.key === "End") next = items.at(-1);
    else if (!search && event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const letter = event.key.toLowerCase();
      next = [...items.slice(index + 1), ...items.slice(0, index + 1)].find((item) =>
        item.querySelector(".picker-option-label")?.textContent?.toLowerCase().startsWith(letter),
      );
    }
    if (!next) return;
    event.preventDefault();
    if (event.key === "Enter") next.click();
    else {
      next.focus();
      next.scrollIntoView?.({ block: "nearest" });
    }
  };

  const content = (
    <>
      <Icon name={icon} size={14} />
      {prefix && showPrefix ? <span className="composer-workspace-prefix">{prefix}</span> : null}
      {branchIcon ? <Icon name="branch" size={14} /> : null}
      <span className="composer-workspace-label">{label}</span>
    </>
  );

  if (!enabled) {
    return (
      <span className={`composer-workspace-item ${className}`} data-tooltip={title}>
        {content}
      </span>
    );
  }

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`composer-workspace-item is-button ${className}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`${menuLabel}. Now: ${prefix ? `${prefix}, ` : ""}${label}`}
        data-tooltip={open ? undefined : `${title}. ${menuLabel}`}
        onClick={() => (open ? close(false) : onOpen(true))}
      >
        {content}
        <Icon name="chevronDown" size={11} className="picker-chevron" />
      </button>
      {open
        ? createPortal(
            // biome-ignore lint/a11y/noStaticElementInteractions: arrow keys move between the filter and the options.
            <div
              ref={menuRef}
              className={`picker-menu place-menu${menuClassName ? ` ${menuClassName}` : ""}`}
              data-side={placement && "top" in placement ? "bottom" : "top"}
              style={
                placement
                  ? { ...placement, maxHeight: Math.min(400, Math.max(160, placement.maxHeight)) }
                  : { left: 0, top: 0, visibility: "hidden" }
              }
              onKeyDown={onKeyDown}
            >
              {search ? (
                <div className="place-menu-search">
                  <Icon name="search" size={13} />
                  <input
                    ref={searchRef}
                    aria-label={search}
                    placeholder={search}
                    spellCheck={false}
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                  />
                </div>
              ) : null}
              <div className="picker-list" role="listbox" aria-label={menuLabel}>
                {shown.map((group) => (
                  <div className="picker-group" key={group.key}>
                    {group.label ? <div className="picker-group-label">{group.label}</div> : null}
                    {group.options.map((option) => (
                      <button
                        key={option.key}
                        type="button"
                        role="option"
                        tabIndex={-1}
                        aria-selected={option.current === true}
                        aria-disabled={option.disabled || undefined}
                        className={`picker-option${option.quiet ? " is-quiet" : ""}`}
                        title={option.detail}
                        onClick={() => {
                          if (option.disabled) return;
                          if (option.current) close(true);
                          else if (option.run) option.run();
                          else if (option.place) onPick(option.place);
                        }}
                      >
                        {option.icon ? (
                          <span className="picker-option-icon" aria-hidden="true">
                            {option.icon}
                          </span>
                        ) : null}
                        <span className={`picker-option-label${option.mono ? " is-mono" : ""}`}>{option.label}</span>
                        {option.side ? <span className="place-side">{option.side}</span> : null}
                        {option.current ? (
                          <span className="place-check" aria-hidden="true">
                            <Icon name="check" size={13} />
                          </span>
                        ) : null}
                      </button>
                    ))}
                  </div>
                ))}
                {shown.length === 0 && !status ? (
                  <p className="place-menu-empty">
                    {needle ? `Nothing matches “${query.trim()}”.` : "Nothing else to pick."}
                  </p>
                ) : null}
                {status ? <p className="place-menu-empty">{status}</p> : null}
              </div>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
