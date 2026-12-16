import { Button } from "../ui/Button.js";
import type { IconName } from "../ui/Icon.js";
import { DEFAULT_SETTINGS, type SidebarView, updateAppSettings, useAppSettings } from "./appSettings.js";
import { LineEditor } from "./LineEditor.js";
import { SettingsGroup } from "./SettingsLayout.js";
import { SidebarPreview } from "./SidebarPreview.js";
import {
  CHAT_DETAILS,
  type ChatPart,
  chatLines,
  hiddenItems,
  type Lines,
  moveItem,
  raiseLine,
  SIDEBAR_TOOLS,
  type SidebarCustom,
  type SidebarToolId,
  togglePart,
  toggleTool,
  toolbarLines,
  toolLook,
  withBox,
  withChat,
  withLong,
  withToolbar,
} from "./sidebarCustom.js";
import "./sidebarSettings.css";

const PARTS: Readonly<Record<ChatPart, { name: string; icon?: IconName; fixed?: boolean }>> = {
  title: { name: "Title", fixed: true },
  time: { name: "Time" },
  project: { name: "Project", icon: "folder" },
  branch: { name: "Branch", icon: "branch" },
  pr: { name: "Pull request", icon: "pullRequest" },
  changes: { name: "Changed lines" },
  agent: { name: "Agent" },
};
const TOOLS: Readonly<Record<SidebarToolId, { name: string; icon: IconName }>> = {
  search: { name: "Search", icon: "search" },
  new: { name: "New chat", icon: "squarePen" },
  add: { name: "Add project", icon: "folderPlus" },
  buddies: { name: "Buddies", icon: "users" },
  prs: { name: "Pull requests", icon: "pullRequest" },
};

const changeToolbar = (change: (lines: Lines<SidebarToolId>) => Lines<SidebarToolId>) =>
  updateAppSettings((current) => ({
    ...current,
    sidebarCustom: withToolbar(current.sidebarCustom, change(toolbarLines(current.sidebarCustom))),
  }));
const changeCustom = (change: (custom: SidebarCustom) => SidebarCustom) =>
  updateAppSettings((current) => ({ ...current, sidebarCustom: change(current.sidebarCustom) }));
const changeChat = (change: (lines: Lines<ChatPart>, view: SidebarView) => Lines<ChatPart>) =>
  updateAppSettings((current) => {
    const { sidebarCustom: custom, sidebarView: view } = current;
    return { ...current, sidebarCustom: withChat(custom, view, change(chatLines(custom, view), view)) };
  });

/** Settings > Appearance > Sidebar: a live preview, then the lines of the toolbar and of each chat. */
export function SidebarSection() {
  const { sidebarCustom: custom, sidebarView: view } = useAppSettings();
  const toolbar = toolbarLines(custom);
  const chat = chatLines(custom, view);
  return (
    <div className="sidebar-settings-page">
      <SidebarPreview />
      <div className="sidebar-settings-controls">
        <div className="sidebar-settings-head">
          <p className="line-editor-help">Drag to move. Click to hide or show. Arrow for box and size.</p>
          <Button
            size="sm"
            disabled={Object.keys(custom).length === 0}
            tooltip="Back to the original sidebar. Colors stay."
            onClick={() =>
              updateAppSettings((current) => ({ ...current, sidebarCustom: DEFAULT_SETTINGS.sidebarCustom }))
            }
          >
            Reset
          </Button>
        </div>
        <SettingsGroup title="Toolbar" bare>
          <LineEditor<SidebarToolId>
            label="Toolbar"
            lines={toolbar}
            hidden={hiddenItems(toolbar, SIDEBAR_TOOLS)}
            about={(tool) => TOOLS[tool]}
            onMove={(tool, to, before) => changeToolbar((lines) => moveItem(lines, tool, to, before))}
            onToggle={(tool) => changeToolbar((lines) => toggleTool(lines, tool))}
            onRaise={(line) => changeToolbar((lines) => raiseLine(lines, line))}
            menu={(tool, line) => {
              const { box, long } = toolLook(custom, tool, line);
              return [
                { label: "Box around", checked: box, run: () => changeCustom((now) => withBox(now, tool, !box)) },
                { heading: "Size" },
                { label: "Long", checked: long, run: () => changeCustom((now) => withLong(now, tool, line, true)) },
                { label: "Short", checked: !long, run: () => changeCustom((now) => withLong(now, tool, line, false)) },
              ];
            }}
          />
        </SettingsGroup>
        <SettingsGroup title="Each chat" bare>
          <LineEditor<ChatPart>
            label="Each chat"
            lines={chat}
            // Under its project a chat never names it again.
            hidden={hiddenItems<ChatPart>(chat, CHAT_DETAILS).filter(
              (part) => view === "activity" || part !== "project",
            )}
            about={(part) => PARTS[part]}
            // The title stays on the first line, so the second cannot go above it.
            firstMovable={2}
            onMove={(part, to, before) => changeChat((lines) => moveItem(lines, part, to, before))}
            onToggle={(part) => changeChat((lines) => togglePart(lines, part))}
            onRaise={(line) => changeChat((lines) => raiseLine(lines, line))}
          />
        </SettingsGroup>
      </div>
    </div>
  );
}
