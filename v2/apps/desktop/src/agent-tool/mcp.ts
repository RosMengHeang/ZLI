import { BUILT_IN_PROVIDERS, READ_AGENT_CONTROL_ACTIONS, SERVICE_TOOL_ACTIONS } from "@zli-v2/contracts";

import type { ZliBrowserCall } from "../browser-tool/client.js";
import { createToolServer, type McpServer, type McpTool, type ToolResult } from "../browser-tool/mcp.js";

export const ZLI_AGENT_TOOL_VERSION = "1.9.0";

const ROOM =
  "ZLI is the app you are running in. The person sees every agent in it as a tile and can watch and steer each one.";

const AGENT_REF = {
  type: "string",
  description:
    "The agent's name or id from list_agents. A unique id prefix of at least 4 characters also works. An agent in another project can be named alone when no agent in your project has that name, or written project/agent, such as api/bob.",
};

const AS_CALLER = {
  type: "string",
  description:
    "Your own name or id from list_agents. ZLI knows you by your worktree, so pass this when other agents share it, such as in a folder without Git. Without it, your message goes unsigned and a new agent is not linked to you.",
};

const BUDDY_JOB =
  "For buddy jobs: ZLI gave you this job as a buddy, in your own worktree and chat. The person sees the job on the buddy's card.";

const BUDDY_TOOLS: readonly McpTool[] = [
  {
    name: "task_done",
    title: "Finish the job",
    action: "buddydone",
    description: `${BUDDY_JOB} Call this when the job is done, with a 2–3 sentence summary of what you changed and how you checked it. For UI changes, pass the screenshot paths from browser_screenshot. If you worked out steps worth reusing on the next job like this in this project, pass them as a playbook. Then end your turn.`,
    properties: {
      summary: { type: "string", description: "What you did and how you checked it, 2–3 sentences." },
      checks: {
        type: "array",
        description: "Commands actually run and their outcomes. Omit private values.",
        items: {
          type: "object",
          properties: { command: { type: "string" }, passed: { type: "boolean" } },
          required: ["command", "passed"],
        },
      },
      remaining: { type: "string", description: "Outstanding risks, skipped checks and decisions needed." },
      screenshots: {
        type: "array",
        items: { type: "string" },
        description: "Paths of screenshots that show the change.",
      },
      playbook: {
        type: "object",
        description:
          "Optional. Steps that worked for this kind of job in this project, for next time: how to run, test or check it, and any pitfall with its fix. Reuse a playbook's title from your brief to correct it.",
        properties: {
          title: { type: "string", description: "The kind of job, such as 'Add an API route'. Up to 120 characters." },
          steps: {
            type: "array",
            items: { type: "string" },
            description: "Up to 12 short steps, each one concrete: a file, a command, a check.",
          },
        },
        required: ["title", "steps"],
      },
    },
    required: ["summary"],
  },
  {
    name: "ask_person",
    title: "Ask the person",
    action: "buddyask",
    description:
      "Ask the person for a decision you should not guess, such as a choice between approaches or whether a project rule applies. Look into it first, then ask one clear question with options. It shows as a question card in your chat (in a buddy job, in their Needs you list). End your turn after asking; the answer comes as your next message.",
    properties: {
      question: { type: "string", description: "One clear question." },
      options: { type: "array", items: { type: "string" }, description: "Up to 6 short answers to pick from." },
    },
    required: ["question"],
  },
  {
    name: "remember",
    title: "Keep a lesson",
    action: "buddyremember",
    description: `${BUDDY_JOB} Keep one short fact worth knowing on later jobs in this project, such as how to run its tests. The person reviews it first; once they keep it, it is in your next briefs for this project.`,
    properties: { note: { type: "string", description: "One sentence, up to 400 characters." } },
    required: ["note"],
  },
  {
    name: "review_verdict",
    title: "Report a review",
    action: "buddyverdict",
    description: `${BUDDY_JOB} For review jobs only: report ok, or notes with the list of what to fix. Notes go back to the buddy that did the work.`,
    properties: {
      verdict: { type: "string", enum: ["ok", "notes"] },
      notes: { type: "array", items: { type: "string" }, description: "What to fix, one item each." },
    },
    required: ["verdict"],
  },
  {
    name: "hand_off",
    title: "Hand part of the job to another buddy",
    action: "buddyhandoff",
    description: `${BUDDY_JOB} Give part of your job to another buddy, such as tests or docs, without stopping your own work. Leave out buddy and ZLI picks the one that suits it. It starts on a branch from yours; its result comes back to you as a message. Jobs can be handed on 3 times.`,
    properties: {
      goal: { type: "string", description: "What the other buddy should do, in a sentence or two." },
      buddy: { type: "string", description: "The buddy's name, from list_buddies." },
      project: { type: "string", description: "A project name, when it is not this one." },
    },
    required: ["goal"],
  },
  {
    name: "list_buddies",
    title: "List buddies",
    action: "buddylist",
    description: "List the person's buddies: name, title, what each did last, and their open jobs.",
    properties: {},
    readOnly: true,
  },
  {
    name: "assign_task",
    title: "Give a buddy a job",
    action: "buddyassign",
    description:
      "For the Primary buddy: give a buddy a job. It runs in its own worktree and chat, and its result comes back to you.",
    properties: {
      buddy: { type: "string", description: "The buddy's name, from list_buddies." },
      goal: { type: "string", description: "The job, clear enough to work from alone." },
      project: {
        type: "string",
        description:
          'A project name, when it is not this one. "web" for work in a buddy\'s own browser: research, forms, accounts, reports.',
      },
      baseRef: { type: "string", description: "The branch to start from. Default: the project's current branch." },
    },
    required: ["buddy", "goal"],
  },
  {
    name: "task_status",
    title: "Check jobs",
    action: "buddystatus",
    description: "See every open buddy job and what finished in the last day, or one job by id.",
    properties: { taskId: { type: "string", description: "A job id or its first characters." } },
    readOnly: true,
  },
  {
    name: "task_revise",
    title: "Change a job",
    action: "buddyrevise",
    description: "For the Primary buddy: send a change request to a running or finished job.",
    properties: {
      taskId: { type: "string", description: "The job id or its first characters." },
      note: { type: "string", description: "What to change." },
    },
    required: ["taskId", "note"],
  },
  {
    name: "goal_done",
    title: "Finish a goal",
    action: "buddygoaldone",
    description:
      "For a lead's planning turn on a goal: say the whole goal is done, with a short summary for the person of what the team did and where to find it. Only once every job on it has ended and the result is checked. Then call task_done and end your turn.",
    properties: { summary: { type: "string", description: "What the team did, 2–4 sentences." } },
    required: ["summary"],
  },
  {
    name: "start_team",
    title: "Start a team",
    action: "buddystartteam",
    description:
      'For the Primary buddy: start a team on a bigger goal, such as "add dark mode with tests". You lead it: on your next turn you plan it into tasks with team_plan, the person checks the plan, each task runs as a buddy job in its own worktree and gets reviewed, and ZLI merges the branches into one team branch for you to sum up. Use assign_task instead for one job.',
    properties: {
      goal: { type: "string", description: "The goal, in the person's words, clear enough to plan from." },
      buddies: {
        type: "array",
        items: { type: "string" },
        description: "Buddy names from list_buddies to work on it. Leave it out to pick per task when you plan.",
      },
      autoStart: {
        type: "boolean",
        description: "Start the plan without the person checking it first. Leave it out to use their default.",
      },
      project: { type: "string", description: "A project name, when it is not this one." },
    },
    required: ["goal"],
  },
  {
    name: "team_plan",
    title: "Hand in a team plan",
    action: "buddyteamplan",
    description:
      "For a team lead's planning turn: hand in the plan, a list of tasks that can run at the same time, each with a short title, the buddy to do it, and notes on what done looks like. Call it once, then call task_done and end your turn.",
    properties: {
      tasks: {
        type: "array",
        description: "Up to 12 tasks.",
        items: {
          type: "object",
          properties: {
            title: { type: "string", description: "What to do, up to 200 characters." },
            buddy: { type: "string", description: "The buddy's name, from your brief or list_buddies." },
            after: {
              type: "array",
              items: { type: "integer", minimum: 1 },
              description:
                "Earlier task numbers (starting at 1) whose approved changes this task needs. Omit for parallel tasks.",
            },
            notes: { type: "string", description: "What done looks like, files to look at, how to test it." },
          },
          required: ["title"],
        },
      },
      notes: { type: "string", description: "Optional. What the person should know before the plan starts." },
    },
    required: ["tasks"],
  },
  {
    name: "set_routine",
    title: "Set up a routine",
    action: "buddyroutine",
    description:
      'For the Primary buddy: give a buddy recurring work. Use schedule as five-field cron in local time ("0 9 * * 1-5" is weekdays at 9:00), or when: ci_failed (with branch), review_requested, or issue_labeled (with label). Routines never push, open PRs, or merge.',
    properties: {
      buddy: { type: "string" },
      goal: { type: "string", description: "What to do each time." },
      project: { type: "string" },
      schedule: { type: "string" },
      when: { type: "string", enum: ["ci_failed", "review_requested", "issue_labeled"] },
      branch: { type: "string" },
      label: { type: "string" },
    },
    required: ["buddy", "goal"],
  },
];

export const AGENT_MCP_TOOLS: readonly McpTool[] = [
  {
    name: "list_agents",
    title: "List ZLI agents",
    action: "agentlist",
    description: `${ROOM} List the agents working in your project: the name and id the other tools take, provider, project, branch, and status. you gives your own name and id, and marks you in the list. sameWorktree marks agents that share your worktree. startedBy names the agent that started a sub-agent.`,
    properties: {
      allProjects: {
        type: "boolean",
        description:
          "Also list agents in the person's other ZLI projects. When ZLI Settings keep agents to their own project, ZLI asks the person first.",
      },
    },
    readOnly: true,
  },
  {
    name: "read_agent",
    title: "Read agent",
    action: "agentread",
    description:
      "Read what another agent has been doing: the recent messages of a chat agent, or the recent output of a terminal agent with color codes removed.",
    properties: {
      agent: AGENT_REF,
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 200,
        description: "Chat messages to return, oldest first. Default 20.",
      },
    },
    required: ["agent"],
    readOnly: true,
  },
  {
    name: "message_agent",
    title: "Message agent",
    action: "agentsend",
    description:
      "Send a message to another agent. It arrives as that agent's next prompt, labeled with your name or id, project, and branch, so say exactly what you need. A busy chat agent gets it after its current turn (the result says queued); terminal agents get it typed into their CLI.",
    properties: {
      agent: AGENT_REF,
      text: { type: "string", description: "The message, up to 8000 characters." },
      as: AS_CALLER,
    },
    required: ["agent", "text"],
  },
  {
    name: "start_agent",
    title: "Start agent",
    action: "agentstart",
    description: `${ROOM} Start another coding agent on a task so it runs in parallel with you. By default it gets its own worktree on a new branch that starts from your branch's last commit, so your uncommitted changes are not in it. In a folder without Git it works in the same folder. The new agent is your sub-agent: its task says you started it and how to reply to you. Follow its progress with read_agent. Not for switching your own branch: when the person asks you to switch branches, do it yourself in your worktree.`,
    properties: {
      provider: {
        type: "string",
        description: `Omit unless the person names a provider. ZLI uses your provider by default or finds one offering the requested model. Built-in: ${BUILT_IN_PROVIDERS.join(", ")}; or a dynamic ACP agent id (acp:<slug>). The name the person sees, such as Claude Code, works too.`,
      },
      prompt: { type: "string", description: "The task, written as the first message the agent gets." },
      mode: {
        type: "string",
        enum: ["chat", "terminal"],
        description: "chat (default) runs it in a ZLI chat, which read_agent reads cleanly. terminal runs its CLI.",
      },
      worktree: {
        type: "string",
        enum: ["new", "same"],
        description:
          "Use new for sub-agents. New branches include the caller's pending changes. Only a top-level launch without a running agent can use same.",
      },
      branch: {
        type: "string",
        description:
          "Branch for the new worktree: a new name, or a branch that exists and is not checked out in any folder. Default: <provider>-<random>.",
      },
      model: {
        type: "string",
        description:
          'Pass the requested model by id or name. Otherwise omit it to inherit your model on the same provider. When the person writes "@Model · Agent · Account [provider/account id/model id]", they picked all three: pass the provider, account id, and model id from the brackets. ZLI refuses to start that model anywhere else while it is what they asked for.',
      },
      reasoning: {
        type: "string",
        description:
          "Reasoning effort level for the initial turn (e.g. low, medium, high, xhigh). Left out, uses the agent's default.",
      },
      account: {
        type: "string",
        description:
          'Which saved account to run under, by name (label) or id, or "usual" for the default login. Supports partial label matches when unambiguous; otherwise returns the saved accounts for that agent.',
      },
      name: {
        type: "string",
        description:
          "A short name for the agent, such as bob, that you and the person can use in place of its id. No other agent in the project may have it.",
      },
      as: AS_CALLER,
    },
    required: ["prompt"],
  },
  {
    name: "find_tools",
    title: "Find tools in connected services",
    action: "toolfind",
    description:
      'Find tools in the services the person connected in ZLI, such as Vercel, GitHub, Linear, Notion, Sentry, or a database. Search with a few words for what you want to do, such as "deploy", "list deployments", or "create issue"; each match comes with its service, name, and the arguments it takes, ready for use_tool. An empty query lists the connected services. Services connected while you work show up here at once.',
    properties: {
      query: {
        type: "string",
        description: "A few words for what you want to do, or a service name. Leave empty to list the services.",
      },
      limit: { type: "number", description: "How many tools to return, 1 to 25. Defaults to 8." },
    },
    readOnly: true,
  },
  {
    name: "use_tool",
    title: "Use a tool from a connected service",
    action: "tooluse",
    description:
      "Call one tool that find_tools returned, with arguments that follow its input schema. The tool's own result comes back as it gave it.",
    properties: {
      service: { type: "string", description: "The service, exactly as find_tools listed it." },
      tool: { type: "string", description: "The tool's name, exactly as find_tools listed it." },
      arguments: {
        type: "object",
        description: "The tool's arguments, following the input schema find_tools returned.",
        additionalProperties: true,
      },
    },
    required: ["service", "tool"],
  },
  {
    name: "connect_service",
    title: "Ask to connect a service",
    action: "agentconnect",
    description:
      "Ask the person to connect a service in ZLI, such as GitHub, Linear, Notion, Sentry, or Stripe, when your task needs its tools and find_tools has none, or when one of its tools says it needs a sign-in. ZLI shows them a prompt to connect or sign in. The result says whether it is already connected, and what to do next.",
    properties: {
      service: {
        type: "string",
        description: "The service: a connector id such as github, linear, or notion, its name, or an MCP server name.",
      },
      reason: { type: "string", description: "One short sentence on what you need it for, shown to the person." },
    },
    required: ["service"],
    readOnly: true,
  },
  {
    name: "request_secret",
    title: "Ask for a secret",
    action: "secretrequest",
    description:
      "Ask the person for an API key, token, or password your task needs. They enter it on a private card in your chat and ZLI keeps it encrypted for this project; you get a code to use it with, never the value. Never ask for a secret in a message or with ask_person. If it is already saved, the result says how to use it. Otherwise end your turn after asking; the answer comes as your next message, with the zli secret command that runs things with it.",
    properties: {
      name: { type: "string", description: "The environment variable it goes in, such as STRIPE_API_KEY." },
      reason: { type: "string", description: "One short sentence on what you need it for, shown to the person." },
      url: { type: "string", description: "Optional. The https page where the person can create or copy it." },
      env_file: {
        type: "string",
        description:
          "Optional. A .env file in your folder that needs it, such as .env.local. The card tells the person it is kept there unencrypted; once they save it you get the command that writes it. Git must ignore the file.",
      },
      replace: {
        type: "boolean",
        description: "Ask again although one is saved, such as when the saved one was refused.",
      },
    },
    required: ["name", "reason"],
  },
  {
    name: "show_html",
    title: "Show a page in the chat",
    action: "showhtml",
    description: `Show an HTML page inline in your chat, where the person reads your reply. Use it for things they should see rather than read: a UI mockup, a chart, a diagram, a side-by-side of options. Not for code they will keep; put that in files.
Rules: one self-contained document or fragment with inline CSS and JS. It runs in a sandbox with no network: only fonts from fonts.googleapis.com and fonts.gstatic.com, and scripts or styles from cdn.jsdelivr.net, unpkg.com, and cdnjs.cloudflare.com load. Images must be data: URLs. The frame grows to fit the page, so do not set a page background or fixed full-window heights.
Use these CSS variables so it matches ZLI's light or dark theme: --background, --foreground, --muted, --muted-foreground, --card, --card-foreground, --border, --primary, --primary-foreground, --accent, --accent-foreground, --green, --red, --amber, --blue, --font-sans, --font-mono, --radius.`,
    properties: {
      html: { type: "string", description: "The page: a full HTML document or a fragment, up to 512 KB." },
      title: { type: "string", description: "A short name for it, such as 'Pricing card'." },
      height: { type: "integer", minimum: 40, maximum: 4000, description: "Optional. Expected height in pixels." },
    },
    required: ["html", "title"],
  },
  {
    name: "show_image",
    title: "Show an image in the chat",
    action: "showimage",
    description:
      "Show an image file inline in your chat, such as one you generated, rendered, or captured. ZLI keeps a copy, so it stays in the chat if the file moves. Takes .png, .jpg, .jpeg, .gif, .webp, and .svg files up to 10 MB.",
    properties: {
      path: { type: "string", description: "The image file: an absolute path, or one relative to your folder." },
      caption: { type: "string", description: "Optional. One line shown under the image." },
    },
    required: ["path"],
  },
  ...BUDDY_TOOLS,
];

/** Finding and using connected services' tools; the agent access setting does not limit these. */
const SERVICE_TOOL_NAMES = new Set(
  AGENT_MCP_TOOLS.filter((tool) => SERVICE_TOOL_ACTIONS.some((action) => action === tool.action)).map(
    (tool) => tool.name,
  ),
);

/** Asking the person changes nothing, so every agent keeps these whatever the access setting. */
const ALWAYS_TOOL_NAMES = new Set([...SERVICE_TOOL_NAMES, "ask_person", "request_secret"]);

const READ_TOOL_NAMES = new Set([
  ...ALWAYS_TOOL_NAMES,
  ...AGENT_MCP_TOOLS.filter((tool) => READ_AGENT_CONTROL_ACTIONS.some((action) => action === tool.action)).map(
    (tool) => tool.name,
  ),
]);

/** A use_tool result is the service's own MCP result, so it passes through instead of being wrapped as JSON. */
function formatAgentResult(action: string, result: unknown): ToolResult {
  if (action === "tooluse" && isRecord(result) && Array.isArray(result.content)) {
    const content: ToolResult["content"] = result.content.flatMap((item): ToolResult["content"] => {
      if (!isRecord(item)) return [];
      if (item.type === "text" && typeof item.text === "string") return [{ type: "text", text: item.text }];
      if (item.type === "image" && typeof item.data === "string" && typeof item.mimeType === "string")
        return [{ type: "image", data: item.data, mimeType: item.mimeType }];
      // Resources and anything newer reach the agent as their JSON.
      return [{ type: "text", text: JSON.stringify(item) }];
    });
    // A structured result reaches the agent as its JSON unless a text part already carries the same.
    if (result.structuredContent !== undefined) {
      const json = JSON.stringify(result.structuredContent);
      if (!content.some((item) => item.type === "text" && item.text === json))
        content.push({ type: "text", text: json });
    }
    return {
      content: content.length > 0 ? content : [{ type: "text", text: "The tool returned nothing." }],
      ...(result.isError === true ? { isError: true } : {}),
    };
  }
  if ((action === "showhtml" || action === "showimage") && isRecord(result) && typeof result.output === "string")
    return { content: [{ type: "text", text: result.output }] };
  return { content: [{ type: "text", text: JSON.stringify(result ?? null) }] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function createAgentMcpServer(call: ZliBrowserCall): McpServer {
  return createToolServer(call, {
    tools: AGENT_MCP_TOOLS,
    serverInfo: { name: "zli", title: "ZLI agents", version: ZLI_AGENT_TOOL_VERSION },
    instructions: `${ROOM} Work with other agents through list_agents, read_agent, message_agent, and start_agent; name them, or write project/agent for one in another project. A call across projects can wait for the person to allow it. Reach services the person connected, such as GitHub or Linear, with find_tools then use_tool, and connect_service when none fits or a sign-in is needed. When only the person can decide something, ask with ask_person. When you need an API key, token, or password, ask with request_secret, never in a message. Show a mockup, chart, or diagram in your chat with show_html, and an image file with show_image. Buddy jobs end with task_done and give parts away with hand_off. The Primary starts a team with start_team; a team lead hands in its plan with team_plan.`,
    targetProperties: {
      cwd: {
        type: "string",
        description:
          "Absolute path of the directory you are working in. Picks your ZLI worktree and project; defaults to this tool's working directory.",
      },
    },
    failureMessage: "The ZLI agent action failed.",
    formatResult: formatAgentResult,
    // Settings can limit what agents may do; listing only allowed tools keeps agents from trying the rest.
    visibleTools: async () => {
      const result = (await call("agentaccess")) as { access?: unknown } | null;
      if (result?.access === "off") return ALWAYS_TOOL_NAMES;
      if (result?.access === "read") return READ_TOOL_NAMES;
      return undefined;
    },
  });
}
