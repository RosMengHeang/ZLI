import type { PullRequestInfo, RuntimeProjection } from "@zli-v2/contracts";
import { Fragment, type ReactNode, useRef, useState } from "react";

import type { AgentSession } from "../sessions/sessions.js";
import { AgentStack } from "../sidebar/AgentStack.js";
import {
  ActivityState,
  BranchName,
  besideTitle,
  ChangedLines,
  ChatMeta,
  ChatRowLines,
  WorktreePrBadge,
} from "../sidebar/ChatRow.js";
import { SessionDot } from "../sidebar/SessionDot.js";
import { SidebarToolbar } from "../sidebar/SidebarToolbar.js";
import { sidebarLookClass, sidebarLookStyle } from "../sidebar/sidebarLook.js";
import { useActiveTheme } from "../theme/applyTheme.js";
import { Icon } from "../ui/Icon.js";
import { useAppSettings } from "./appSettings.js";
import { type ChatDetail, chatLines } from "./sidebarCustom.js";
import "../sidebar/sidebar.css";

type Sample = {
  title: string;
  project: string;
  branch: string;
  provider: string;
  status: AgentSession["status"];
  time: string;
  additions: number;
  deletions: number;
  pullRequest?: PullRequestInfo;
};

const pullRequest = (number: number): PullRequestInfo => ({
  number,
  url: `https://github.com/acme/shop/pull/${number}`,
  state: "OPEN",
  isDraft: false,
});

/** One chat in each state that looks different: open and quiet, running, and waiting on the person. */
const SAMPLES: readonly Sample[] = [
  {
    title: "Fix the login bug",
    project: "shop",
    branch: "fix/login",
    provider: "claude-code",
    status: "ready",
    time: "5m",
    additions: 42,
    deletions: 8,
    pullRequest: pullRequest(128),
  },
  {
    title: "Add dark mode",
    project: "shop",
    branch: "dark-mode",
    provider: "codex",
    status: "working",
    time: "1m",
    additions: 210,
    deletions: 36,
  },
  {
    title: "Update the tests",
    project: "api",
    branch: "more-tests",
    provider: "claude-code",
    status: "waiting",
    time: "2h",
    additions: 18,
    deletions: 0,
    pullRequest: pullRequest(64),
  },
];

const noProjection = { buddies: [], tasks: [], requests: [], threads: [] } as unknown as RuntimeProjection;
const noop = () => undefined;

function detailOf(chat: Sample, detail: ChatDetail): ReactNode {
  if (detail === "time") return <span className="session-time activity-time">{chat.time}</span>;
  if (detail === "agent")
    return (
      <span className="session-agents">
        <AgentStack providers={[chat.provider]} size={13} />
      </span>
    );
  if (detail === "project")
    return (
      <span className="activity-project">
        <Icon name="folder" size={12} />
        <span>{chat.project}</span>
      </span>
    );
  if (detail === "branch") return <BranchName branch={chat.branch} />;
  if (detail === "changes") return <ChangedLines additions={chat.additions} deletions={chat.deletions} />;
  return <WorktreePrBadge pullRequest={chat.pullRequest} />;
}

/**
 * The sidebar with sample chats, drawn with its own toolbar, rows and colors. A click picks a chat, to see
 * how the open one looks; nothing else in it works, so the keyboard and screen readers pass it by.
 */
export function SidebarPreview() {
  const { sidebarCustom: custom, sidebarView: view, sidebarLook: look, layout: windowLayout } = useAppSettings();
  const theme = useActiveTheme();
  const searchRef = useRef<HTMLInputElement>(null);
  const lines = chatLines(custom, view);
  const [openTitle, setOpenTitle] = useState(SAMPLES[0]?.title);

  const activityRow = (chat: Sample) => (
    <li className="session-entry" key={chat.title}>
      <button
        type="button"
        tabIndex={-1}
        onClick={() => setOpenTitle(chat.title)}
        className={`session-row is-activity${lines.length > 1 ? "" : " is-short"}${chat.title === openTitle ? " is-active" : ""}`}
      >
        <ChatRowLines
          lines={lines}
          title={<span className="session-title">{chat.title}</span>}
          mark={<AgentStack providers={[chat.provider]} size={14} />}
          part={(detail) => detailOf(chat, detail)}
          state={(withTime) => <ActivityState session={chat} unread={false} time={withTime ? chat.time : ""} />}
        />
      </button>
    </li>
  );

  // Under its project a chat is one line that grows by what is picked. The heading already names the project.
  const projectRow = (chat: Sample) => {
    const { before, after } = besideTitle(lines);
    const pick = (details: readonly ChatDetail[]) =>
      details
        .filter((detail) => detail !== "project")
        .map((detail) => <Fragment key={detail}>{detailOf(chat, detail)}</Fragment>);
    const below = lines
      .slice(1)
      .map((line) => line.filter((part) => part !== "project"))
      .filter((line) => line.length > 0);
    return (
      <li className="session-entry" key={chat.title}>
        <button
          type="button"
          tabIndex={-1}
          onClick={() => setOpenTitle(chat.title)}
          className={`session-row is-one-line${below.length > 0 ? " has-meta" : ""}${chat.title === openTitle ? " is-active" : ""}`}
        >
          <span className="session-face">
            <SessionDot session={chat} unread={false} quietStart />
          </span>
          <span className="session-copy">
            <span className="session-line">
              {pick(before)}
              <span className="session-title">{chat.title}</span>
            </span>
            <ChatMeta lines={below} part={(detail) => detailOf(chat, detail)} />
          </span>
          <span className="session-side">{pick(after)}</span>
        </button>
      </li>
    );
  };

  const projects = [...new Set(SAMPLES.map((chat) => chat.project))];
  return (
    <div className="sidebar-preview" aria-hidden="true">
      <div className={`sidebar${sidebarLookClass(look, windowLayout)}`} style={sidebarLookStyle(look, theme)}>
        <div inert>
          <SidebarToolbar
            custom={custom}
            projection={noProjection}
            hasProjects
            searchRef={searchRef}
            query=""
            onQuery={noop}
            onSearchKeyDown={noop}
            newAgentShortcut={undefined}
            onNewAgent={noop}
            onOpenProject={noop}
            onOpenBuddies={noop}
            onOpenPullRequests={noop}
            pullRequestsOpen={false}
            openPullRequests={2}
          />
        </div>
        <div className="sidebar-scroll">
          {view === "projects" ? (
            projects.map((project) => (
              <section className="sidebar-project" key={project}>
                <div className="project-label">
                  <span className="project-toggle">
                    <Icon name="folder" size={13} />
                    <span className="project-name">{project}</span>
                  </span>
                </div>
                <ul className="session-list">{SAMPLES.filter((chat) => chat.project === project).map(projectRow)}</ul>
              </section>
            ))
          ) : (
            <ul className="session-list">{SAMPLES.map(activityRow)}</ul>
          )}
        </div>
      </div>
    </div>
  );
}
