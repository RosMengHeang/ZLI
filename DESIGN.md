# ZLI interface direction

## Design read

ZLI is a local workspace for developers who run several coding agents at once.
The style is a light gray ground with one white work card floating on it, in the
manner of the product UIs collected on inspora.design. Groups inside the card sit
in a light well holding white blocks (card > well > block). Type is small (12 to
14px), numbers, paths, branches and timings are mono, status is a dot pill, and
progress is drawn as segmented ticks or pixel grids. Primary buttons are small
black pills; blue is the working color. Floating layers (menus, popovers, the
palette, toasts) are frosted glass. The approved prototype is
`docs/superpowers/specs/2026-11-28-minimal-redesign.html`.

## Identity

ZLI is a room for work already in motion, not a marketing page. The repository
is home, agents are the visible workers, and Terminal, Files, Browser, and
Changes are tools on the same work surface. Every number and status on screen
comes from real project, process, or Git state.

## Where the system lives

- `v2/packages/ui/src/tokens.css` holds every color, size, radius, shadow,
  duration, and z-index. Component CSS uses these variables, not raw values.
- `v2/packages/ui/src/primitives.css` styles the shared building blocks:
  buttons, key caps, fields, switches, badges, status dots, segmented
  controls, tooltips, dialogs, pane headers, toolbars, banners, empty states,
  and spinners.
- `v2/apps/web/src/ui` has the React side of those primitives: `Button`,
  `IconButton`, `Kbd`, `Tooltip`, `Dialog`, `Segmented`, `Switch`, `Badge`, `Field`,
  `Select`, `Picker`, `Menu`, `ProviderMark`, `ModelMark`, `PaneHeader`, `EmptyState`, and
  `LoadingState`.
- Each feature keeps its own stylesheet next to its components, for example
  `sidebar/sidebar.css`, `sessions/tile.css`, `chat/chat.css`, and
  `files/files.css`.

New UI should be built from these pieces. If a screen needs something they do
not cover, add it to the primitives instead of styling it locally.

## Palette

- Colors come from themes. `v2/packages/ui/src/themes.ts` defines Light
  (`daylight`, the default), Midnight and Dark (`onyx`), and the
  chosen one is applied to the root element before the first render. Each
  theme sets every color token, the terminal palette, and the syntax colors,
  and a test holds every theme to the text contrast rule below. The values
  in this section are Light's. Settings > Appearance and the command
  palette switch themes.
- People can make their own themes in a theme editor that floats over the
  app, so changes show on the real interface as they are made. Its form has
  a name, a Light or Dark switch, and the colors as rows: name on the left,
  a round swatch and an editable hex value on the right. By default there are
  two rows, the sidebar (with the rest of the window) and the terminal;
  everything else is derived and checked for contrast. Advanced lists every
  color by area (backgrounds, text, buttons, menus, status) with a filter.
  A swatch opens a picker card beside the editor: one-click swatches, the
  saturation and hue picker, and HEX and RGB fields. The inspect button in
  the header (Ctrl+Shift+C) works like the element picker in browser
  developer tools: the element under the pointer shows its margin, border,
  padding, and content, with a label naming it, its size, and its theme
  colors, and a click opens the color it uses. "Pick a color from the app" lets the person click any part of the app
  to jump to the colors it uses. The editor warns while text falls below
  4.5:1.
- The canvas (`#ececeb` in Light, the default) is the window itself: the sidebar
  sits directly on it with no border.
- The work area is one white card (`--zli-card`, radius `--zli-radius-card`,
  `--zli-shadow-card`) inset 8px from the window. Inside it, regions meet at 1px
  hairlines. Groups use `.zli-well` (light raised fill, inset hairline) holding
  `.zli-block` white blocks.
- Floating layers use `.zli-glass`: translucent `--zli-glass`, a
  `--zli-blur` backdrop blur, `--zli-shadow-float` and a light top edge.
- Progress is `.zli-ticks` (set `--p` and `--c`), small glyphs are `.zli-pixels`,
  status is `.zli-pill` with `is-working`, `is-ok`, `is-warn`, `is-bad`, `is-info`.
- Text has three readable steps (text, muted, dim). Each one passes WCAG AA
  (4.5:1) on every surface. The disabled color is only for disabled controls.
- Primary buttons are ink pills (`--zli-primary`, `--zli-primary-ink`).
- There is one accent per theme (blue in the built-in ones, `--zli-working`). It marks work in progress,
  keyboard focus, and the selected agent, and nothing else. Selected
  segments use a neutral raised fill, and selected choice cards get an accent
  edge, not a blue panel. A model named in a message is the one exception: it
  takes its maker's color (Claude orange, Gemini and Kimi blue), because the
  color says who made it. Other makers use the text color.
- Green, amber, and red mean process or Git state: running or ready, working
  or modified, failed or deleted. They are not decoration.

## Typography

- Geist and Geist Mono are the default fonts. They ship with the app as
  variable fonts (`@fontsource-variable/geist` and
  `@fontsource-variable/geist-mono`), so every machine renders the same type.
  Inter and JetBrains Mono ship too, as choices in Settings > Appearance. Segoe UI Variable, the system UI
  font, SFMono-Regular, Cascadia Mono, and Consolas remain as fallbacks.
- Monospace is used for paths, branches, diffs, timestamps, and terminal
  output. Code, diffs, the editor, and terminals turn ligatures off so
  operators such as `!=` and `=>` read as typed. The terminal measures its
  cells again once the bundled font has loaded.
- The type scale runs from 11px to 21px (`--zli-text-2xs` to `--zli-text-xl`)
  and grows with the interface size in Settings. Body copy is 14px, secondary
  text 13px, and metadata 11px to 12px. Tabular numbers are used wherever
  counts or sizes line up.

## Spacing and sizing

- Spacing uses a 4px scale with 2px, 6px, and 10px half-steps for dense
  chrome.
- Controls come in four heights: 20, 24, 28, and 32px. The top bar is 44px
  (also the desktop title bar height), pane headers and agent tile headers
  40px, and toolbars 36px.
- Regions inside the work card meet at 1px hairlines, which is also where the
  panel and drawer resize handles live. A handle shows a line only while hovered or
  dragged.
- Radii are 6 to 8px on controls, 10px on blocks, 14px on the work card and
  wells, and 16px on dialogs, the palette and the composer. Primary buttons,
  status, tabs and segmented tracks are pills.
- Icons come from Hugeicons (`@hugeicons/core-free-icons`) through
  `v2/apps/web/src/ui/Icon.tsx`; nothing imports an icon package directly.

## Slanted cards

The slanted cut is ZLI's own shape. It marks the two places where the person decides or moves through steps, and
it stays rare so it keeps that meaning. Menus, settings, lists and ordinary dialogs never use it.

| | Warning dialog | Step card |
|---|---|---|
| Says | Check this before it is lost | Here is the step you are on |
| Build with | `WarningDialog` | `DockShape` and `DockTabs` from `ui/StepDock.tsx`, in a `.step-dock` |
| The cut piece | Bottom left corner, holds the warning icon | One for each closed step, and one for the fold button |
| Used for | Deleting, overwriting, stopping work | Changes, agent questions and requests, plan and queue |

Both are drawn as an SVG behind the content, and both take their sizes and colors from `tokens.css`:

| Token | Use |
|---|---|
| `--zli-slant-gap` (4px) | The space between pieces, and between the frame and its panel |
| `--zli-slant-row` (38px) | The row of steps |
| `--zli-slant-piece-height` (34px) | A closed step, the fold button's piece, and the warning icon's piece |
| `--zli-slant-frame` | The raised frame the open step grows out of |
| `--zli-slant-panel` | The inner panel that holds the content |
| `--zli-slant-piece` | A closed step |
| `--zli-slant-shadow`, `--zli-slant-shadow-dialog` | The soft drop under a step card, and under a warning |
| `--zli-radius-block` (10px) | The inner panel's corners |

- The colors are mixed from the theme's own, so custom themes need nothing extra.
- The three sizes are also constants in `dockShape.ts`, because the shape is drawn in code. Change both together; a
  test fails when they differ.
- Cards above the message box use `--zli-raised` for the frame and `--zli-card` for the panel and pieces, with no
  shadow, so they match the message box under them.
- Steps show icons or numbers, never dots: a green check (`--zli-green`) is done, `--zli-working` is the one to do
  now, a red alert (`--zli-red`) failed, and `--zli-dim` has not started.
- The strip under the panel holds the buttons: one main pill at the right end, and plain buttons before it. A card
  with nothing to press has no strip.
- One step has no tabs. Up to four tabs show their names, five to eight show only the open one's, and more than
  eight become a count such as "2 of 9".

What each card does is under Composition and Interaction.

## Composition

- In the desktop app the renderer draws the title bar. The native title bar
  and menu row are hidden; Windows and Linux keep native window controls
  through the title bar overlay, and macOS keeps its traffic lights. The top
  bar and the sidebar's top row drag the window, and the top bar pads its
  right edge so the window controls never cover the search trigger.
- The left sidebar is the home for projects, agents, and worktrees.
  Collapsing it removes it completely so the workbench gets the full width.
  It is 256px wide, 236px under 1240px, and 216px under 1080px. The top holds
  Add project (folder with a plus) as a plain row, then New agent as the one
  raised button, the window's main action; the New agent shortcut appears
  when it is hovered or focused. Its icon is an agent tile
  with a shell prompt and a plus breaking out of the corner, used wherever
  New agent appears (sidebar, project row and menu, top bar, empty board,
  command palette), so it never shares the pen on a square that New chat
  uses. With no projects the Projects heading is gone, New agent is disabled,
  and the sidebar says what to add. Plan limits sit above the footer on a surface-tone card
  with no border. The footer holds the runtime status, Usage, Settings, and
  Help.
- A project's name folds its agents and worktrees away, with a chevron that
  shows on hover or while folded. A folded project shows its agent count,
  in blue or amber when an agent there is working or waiting. The project
  row also holds Create worktree (a branch icon) and New agent here (the
  New agent icon), both shown on hover.
- Worktrees have no section of their own. An agent in a worktree shows the
  branch on a second line under its title, with commits to push or pull,
  the pull request and its checks, the setup or worktree status when it is
  not plain Ready, and the changed file count. When that worktree failed or
  needs setup approval, the fix (Retry, Review setup, Setup output) shows
  under the first agent in it.
- Worktrees no agent runs in fold into one "N worktrees without agents"
  row under the agents. It starts folded, but still lists the worktree in
  view and any that is being created, failed, or waiting on the person.
  Folded projects and opened worktree rows are remembered across restarts.
- Chats on other machines (sandboxes, SSH hosts, paired desktops) sit in the
  same list as the ones here. Every row leads its second line with the folder.
  A chat that runs elsewhere ends that line with a small tag, the machine's logo
  and name; a chat here has none. When the line is short of room the folder and
  the pull request number stay, the tag keeps only its logo, and the branch
  drops its "feat/" part, then shortens, then goes. The tooltips have all of it.
- The All activity menu narrows the list to one machine or one folder, and says
  each machine's kind and state. A picked machine gets a line under it with its
  state and Open, which wakes or connects it. By project, a remote chat sits
  under the folder of the same name, and only the logo shows in its one-line row.
  Mark as done, Pin, and search work on remote chats too. Clicking one opens it
  in the main work card just like a local chat, with no extra top bar; a floating
  reconnect banner appears only if the link drops, and clicking any local chat or
  New chat returns to this computer. Opening a machine never reloads the window.
- A new sandbox opens one setup window: the GitHub repository and an optional
  token, with packages, commands, secrets, and allowed websites folded under
  one row, then plain progress lines, then the agents on it with Install and
  Sign in. The footer says Ready only when an agent there is signed in. When ZLI
  cannot check that, it says Ready to try and still lets a chat start. The setup is saved per project and offered
  for the next sandbox. The first-run intro never shows on another machine.
- The place menu under a new chat has New sandbox. Picking it opens New sandbox settings only while something
  is missing: the service key, the agent's sign-in, an optional GitHub token, and the project's setup as ZLI
  read it from its own files, all in one form. After that, Send starts the sandbox. Its progress is one card in
  the notice stack with one line, "2 of 6. Installing the agent.", and Stop. It opens the chat by itself only
  while the person is still where they sent it from and is not typing; otherwise the card offers Open the chat.
- Computers on the same network that share themselves show under On this network in Settings > Machines and in
  the place menu. Connect shows six digits on both screens; the person compares them, then allows it on the
  other computer. A request shows as a notice there wherever that person is in the app.
- Wherever a machine is listed (Settings > Machines, the card at the top right of a
  chat, Move chat) its state (Connected, Paused, Signed in) is plain gray
  text (`StateText`), with no dot and no fill. Only a problem takes a text
  color, and a small spinner shows while something is connecting.
- The Browser panel on a sandbox or SSH host lists the apps running there by
  port and opens one in place. The address field shows the port and lets the
  person change only the path. The page hides under any dialog or menu.
- An agent that finishes or needs input on another machine raises the same
  notification as one here, led by "On" and the machine's name. A service with
  a time limit ZLI cannot extend says so before the sandbox is made.
- A new chat's machine is picked from a This computer chip on the start screen
  and in the row under the message box. Run on another machine and Move chat
  state the agent and account that go on there when it is the same account;
  otherwise they say why not and wait for an agent to be picked.
- Agent and worktree rows have no floating buttons. Each has one "..."
  menu at its end, in the spot of its time or status, shown while the row
  is pointed at or focused. An agent's menu has Stop agent, Copy branch
  name, and Delete agent. A worktree's menu has its setup and retry fixes,
  Cancel while it is being created, and Delete worktree (or Forget
  checkout, which never touches disk). Delete worktree asks in a warning
  dialog, Forget checkout in a plain one. A checkout stuck in Queued can
  still be forgotten.
- Agent rows are indented under their project, with the provider mark and
  the title. The selected agent gets a fill, not a stripe.
  The right side shows the status while the agent is starting, working,
  waiting, or failed; otherwise it says Background for an agent without a
  tile, or how recently the agent was active. The branch and worktree path
  are also in the row's tooltip and the tile header.
- The top bar has the breadcrumb (project, then branch in mono) on the left,
  then icon-only panel toggles with Terminal (a shell prompt, the same icon
  as the terminal drawer's header) split from Files, Browser, and
  Changes, then the command palette trigger. Each toggle's name is its
  accessible label and its tooltip says what it will do and shows its
  shortcut.
- The center is a grid of agent tiles. Columns follow the agent count (one,
  two, three, then four) but drop before a tile would fall under 380px, so a
  narrow grid stacks agents into rows of at least 260px and scrolls past
  that. Each tile switches between the agent's terminal and a chat view, can
  be maximized, and docks a restart bar when its process ends.
- A tile header shows the bare provider mark, the title, the branch in mono,
  and the status, then the view switch and the window actions. A chat that
  another chat started (an agent brought in, or a helper) shows the starting
  chat's title first, then a slash and the agent's name; the title goes
  back to that chat and is the first thing to shorten.
- Agents brought into a chat sit under the message box as one button: their
  faces overlapped, then the name and its Ask or Work tag when there is one,
  or a count. Its menu lists each agent under its name and mode, with
  Message, Open, Stop, and Remove from chat, which asks once. Sub-agents the
  chat's agent started get their own button after a thin rule, tagged
  Sub-agent, with the model beside each name in the menu; Bring in shows only
  next to agents the person brought in. A message one agent sends another
  reads as a quote labeled with the sender ("neon4 · sub-agent"), never as
  the person's bubble, and a long one shows its first lines and Show all. The header and
  the body share one surface with no rule between them. The active tile gets
  an accent edge because that is where typing goes.
- The first tile action is Environment (a monitor). It opens a small dark
  popover under the button: where the agent works (Local or Worktree, with
  the end of the path in mono), Changes with the +/− line totals (opens the
  Changes panel), the branch (opens Branches), then one Git action. With
  uncommitted changes that is a commit message field and Commit and push, or
  Commit when the repository has no origin; with commits waiting it is Push;
  otherwise it stays disabled and says why. A folder without Git shows only
  where the agent works.
- In a chat that button shows the computer column instead: one well of white
  blocks. The first is where the chat works (folder with Open in, machine,
  branch). Running shows only while a server or command the chat started is up,
  each with Stop; a program the chat did not start is never listed, even when a
  command printed its address. Changes holds the uncommitted files with Commit &
  push under them, and gives way when nothing waits and there is a pull request
  to show. Pull requests come last, each once: the branch's own first with
  Merge, the others below as quieter rows. Open ones always show; merged and
  closed ones fold. Rows share one icon column and one text column,
  and nothing is said twice.
- A chat tile also has New chat (pen on a square, Mod+Shift+O), a menu with
  Blank chat and Start with recent context, which brings the end of the
  current chat along as a file. The current chat stops and stays in Chat
  history (a clock), shown once the tile has more than one chat, newest
  first with its age and status. A stopped chat the agent can pick up again
  keeps its composer, and the next message resumes it.
- In chats, user messages are right-aligned bubbles,
  replies are plain text in a centered column, and the log fades out above
  the composer. Tiles under 520px use smaller gutters and 13px text.
- A sub-agent's page is drawn like any chat: the same bubbles, replies, steps,
  and folds. The header reads chat name / sub-agent name, and the chat name
  goes back to the main chat. For a sub-agent Claude Code or Codex started by
  itself, the message box says that the main agent passes the message on, and a
  sent message stays on the page, also after leaving it, with its delivery state
  until the sub-agent has it. One the main agent skipped or may have reworded
  stays in its place with a note saying so. The main chat keeps one small line for it ("To",
  the name, the words) that opens the page. A running sub-agent has its own
  Stop, on its row and on its page. What a sub-agent asks shows on its page,
  under its name, as well as in the main chat, and its row says Needs your
  input. One that failed or was stopped offers Continue as ZLI agent, then
  Finish the job (with the main chat's permissions, never more) or Review only,
  and the new agent opens once it has started. The original is stopped first, and
  when the new agent cannot start, the offer stays. A failure says why, once.
  Agents that share no transcript show the task and the report, with no message
  box.
- The composer footer is one row of 28px controls on the 8px radius. On the
  left a single + button opens a menu with Attach files, Attach a window
  (only in the desktop app), and Saved prompts, each with an icon and a
  one-line hint, so the row is not a run of loose icons. Pasting, dropping
  files, and typing / still work without it. A short rule then separates it
  from the Model, Reasoning, and Permissions pickers. They are quiet chips
  (icon, label, small chevron, no border until hovered) and open a dark
  popover list instead of a native select, whose option list follows the
  system's light theme. Each model shows its maker's logo in the list and in
  the closed chip. The default model shows the agent's own mark, since that
  agent picks it. In the agent rail, resting on an account previews its models
  and a click keeps it, so crossing another account on the way to a model never
  changes the pick. The current account keeps its place in the rail; only pins
  move accounts to the front. No two accounts of an agent share a tag. An
  unknown model shows a neutral chip glyph (pins on two
  sides, so it never reads as a gear). Reasoning shows a meter of three
  rising bars filled up to the level, in the chip and on each option, so the
  level reads at a glance. Attach a window uses a camera, the usual icon for
  a screenshot. An unset model or
  reasoning level is written in the dim text color, so a choice the person
  made stands out. The tooltip gives the full model name.
- Typing @ in the message box also offers models, under Buddies and above
  files: each agent's default first, more as a name is typed. A picked model
  reads as its maker's logo and bold name in the line of text, in the box and
  in the sent message; the agent gets the plain "@Claude Opus 5.6". Backspace
  right after a name takes the whole name. A model that several agents or
  accounts can run opens a second list, Where to run it: Let ZLI choose is
  first and already picked, so a second Enter or typing on skips it, then one
  row per agent and account. The sentence shows only the model, in the box, the
  sent message, and the chat's title; resting on the name says "Runs on Droid,
  Work", and the agent still gets "@Claude Opus 5.5 · Droid · Work" with the ids
  of all three in brackets, so accounts with the same name never mix. A model with one
  place to run takes it without asking. A line the
  chat does not show tells the agent which provider, model and account to start, and ZLI
  refuses a start that goes against the pick. The start
  screen's box has the same @ list, for models only. The text box stays a real text box
  with the names drawn over it, so in the box the logo has only the width of
  the "@" and must not grow past it.
- A skill picked with $ and a web address read the same way, in the line of
  text and never as a chip above the box. A skill is the puzzle icon and its
  bold name in the text color, since no maker stands behind it. An address is
  the site's icon and the address without "https://", in the link blue. Ctrl+click
  opens it from the box. In the sent message a pull request or issue
  shortens to its number, and a skill the sentence names is not repeated as a
  tag under it. Typing, pasting, undo, copy, and the caret work as if the
  text were plain. Files, "#" items, people, and quotes stay chips.
- In a narrow tile the row keeps every control and drops words: the
  reasoning level under 560px, and the model name, the rule, and the
  context meter under 360px. Only the model name truncates before that.
  The row under the box does the same: the Local or Worktree word goes
  under 600px, the permission label under 520px, and the folder name under
  480px. The folder name shrinks before the branch does, so the branch
  stays readable.
- Permissions have three levels, from least to most an agent may do alone:
  Read only (a closed lock), Auto (a shield with a check), and Full access (an
  open lock). Each option carries a one-line description. The chip stays
  neutral because the mode is a choice, not a process state; only the Full
  access lock takes a muted amber, wherever it appears, because the agent then
  acts without asking. Agents that keep one mode for the whole chat show it
  as a static chip of the same shape without the chevron.
- A change picked during a reply shows as one line in the tray above the
  message box: what it is, when it takes effect, Cancel, and Switch now. An
  agent waits for the reply and the queue; reasoning and permission go with
  the next message. Messages sent while an agent switch waits show under the
  line and go to the new agent. A switch that failed stays there with the
  reason and Try again. The phone shows the same line inside its message box.
- Send is a split button: the arrow sends, and a narrow chevron beside it
  opens a one-item menu, Send as Best of N (Mod+Shift+Enter). That opens a
  compact popover anchored above the composer, not a dialog: a title row with
  a 2, 3, 4 run switch (3 by default), a segmented row of presets (Same agent,
  Different approaches, Different agents, Last used), one row per run with the
  composer's agent and model pickers and an approach picker, and a footer that
  says how many worktrees it creates beside the Start runs button. The typed
  message is the prompt for every run; an approach adds one line after it.
- The context ring shows in every chat once it has started. Without a reading
  from the agent it stays empty and its popup says so; it never shows 0.
  When the next message will compact a long chat first, a chip beside Send
  says so with the size (Compact 240k). Pressing it keeps the full history
  (Keep 240k). In a narrow tile the chip drops the word and keeps the size.
- Compacting is housekeeping: it never marks a chat unread, sends a Finished
  notification, or moves the chat up the sidebar.
- Hovering a sent user message shows a quiet Try N ways button to its left.
  It opens the same popover with the message quoted, and the runs start from
  the files as they were before that message.
- Runs list under the chat they came from in the sidebar, behind a thin rule
  and a Best of N heading. Each row has a Run N badge, the run's branch in
  mono, and its live status: Running in blue, Done in green, Failed in red.
  The heading counts finished runs, then turns into a Compare button when
  every run has stopped, and a notice says the runs are ready. Tiles carry
  the same Run N badge next to the branch.
- The race track draws a run's recorded steps as ticks on a time axis all runs
  of the group share: gray for a step, ink for an edit, green for a check that
  passed, red for a failure, and the working color for now. It never estimates
  progress. The chat the runs came from shows one lane per run with its track,
  current step, and time; a lane opens its run.
- Compare is one row per run on the well surface, with the numbers in fixed
  columns so they compare straight down, the race track, and the run's
  actions. Fastest, Cheapest, and Smallest are words under the number, and
  show only when every finished run has that number. Below, a table of changed
  files picks one file, shown from every run in equal columns. Keep this one is
  a primary button only on the reviewer's pick. Keeping asks once, names the
  branches it deletes, then removes the other runs with their worktrees and
  branches, and the kept run becomes an ordinary chat.
- Previews puts every run's app in equal columns under its run number and
  actions. A page is laid out at the chosen width, scaled down to fit its
  column, and never scaled up. The pages are native views drawn over the
  window, so this view never scrolls, tooltips next to a page open upward, and
  a page hides while a dialog covers it. A preview that stopped shows its last
  output in the page's place.
- Terminal, Files, Browser, and Changes open from the top bar. Files,
  Browser, and Changes share one resizable column on the right, and each
  remembers its own width. Files opens at 640px so the tree fits beside the
  editor, Browser at 560px, and Changes at 520px, each capped at 45% of the
  window. Panels never float over the agent grid.
- Changes ends in one card with four steps as tabs: Commit, Push, Pull request, Checks. It is drawn in the warning
  dialog's shape: the open step rises out of a raised frame, the other steps are separate slanted pieces with an even
  4px gap, the content sits on an inner panel, and the buttons sit in the strip under it. Only the open step shows, with one main button (Commit 3 files, Push, Create PR, then Send
  to agent while a check fails and Merge PR once they pass). Each tab has an icon, never a dot: a green
  check when done, an alert in red when failed, otherwise the step's own icon, blue to do now and dim when not started.
  The pull request's state and review use icons the same way. The panel opens the step that comes next and moves on when the open one is finished.
  Once the person works in a step, nothing else moves it, so an agent's edit never takes a half-written message away.
  Merge, Copy link, Stash changes, Compare and pull, and Merge into another branch are in the panel's "..." menu.
  Stashes show above the card only when there are some.
- That shape is the step card, `StepDock` in `ui` and `.step-dock` in the primitives: slanted tabs over a raised frame,
  an inner panel, and a strip for the buttons. It holds work that goes in steps or waits on the person: the steps in
  Changes, and the cards above the message box, which take the message box's own well and block colors. With one thing to show it has no tabs, only a line naming it.
- What an agent asks is a step card above the message box. Several questions are one tab each, a number that turns into
  a green check once answered, and a click goes back to any of them. Past four only the open tab has its name, three times
  as wide as the others, which shrink to a number or a check, and the strip counts the answers. Past eight there are no
  tabs, and the topic sits over the question. The strip says who asks, then a plain Back and a pill for Next or Send answers.
  A request to run a command or for a secret has the same frame without tabs. Outside its chat the card leads with
  the chat's name.
- The agent's plan and the messages waiting their turn share one step card above the message box: Plan and Up next.
  The tabs show only when there is both a plan and a message; a plan alone has its name, one segment for each step, and
  the count on that row instead. Open, the row always ends in a small slanted piece that folds the card, and there is no
  strip under the panel unless the plan waits for the go-ahead. A done step has a green check, the one in hand
  three quarters of a ring on a soft fill, the rest an empty ring. The card folds to one line with the step in hand,
  the progress, and the number of waiting messages. A finished plan gives way to the queue, or folds by itself. A
  card the person folded stays folded.
- The terminal drawer is its own island under the grid. It starts closed.
  Opened without a shell, it is a single row with Start terminal; once a
  shell runs it takes its remembered height.
- The agent grid always keeps at least 320 by 160 pixels. When the window
  is too small for a panel's or the drawer's remembered size, the panel or
  drawer shrinks to fit, and grows back to that size when the window does.
- Notices and the attention bar take the island shape above the workbench
  instead of running edge to edge across the window.
- Dialog forms stack labelled sections: the label sits above its control and
  a one-line hint below it. The New agent dialog has no message box; it picks
  where and how the agent runs, and the person types to the agent once it
  starts. Its sections are Project (only with more than one), Agent as cards
  with the provider mark and installed version, View and Workspace as
  segmented controls, then Model and Permissions side by side. Those two are
  field-style pickers that open the same dark list as the composer, with the
  maker's logo beside each model and an icon and description for each
  permission level. The footer shows the branch a new worktree will create.
- Usage leads with four metric cards (turns, input, output, estimated cost),
  a period switch, and bordered tables by agent and by chat. Help lays its
  shortcuts out in two columns and ends with support actions as cards.
- Every panel starts with the same pane header: icon, title, context, then
  actions. Toolbars below it use the same height and control sizes.

## The phone app

ZLI Remote has its own guide, `v2/apps/mobile/DESIGN.md`: its colors, type, layout,
components and screens. It shares the desktop's themes, icons and wording, and wins
over this file for anything under `v2/apps/mobile`.

## Interaction

- Every icon-only button has an accessible name and a tooltip. When an action
  has a shortcut, the tooltip shows it.
- Shortcuts appear as key caps in the command palette, in tooltips, and in
  the help dialog. Buttons do not print key caps inside them. Ctrl and Cmd both work. The main ones are
  Mod+K for the command palette, Mod+N for a new agent, Mod+P to go to a file,
  Mod+Shift+F to search in files, Mod+B for the sidebar, Mod+J for the
  terminal drawer, Mod+Shift+E for Files, Mod+Shift+B for Browser,
  Mod+Shift+G for Changes, and Mod+, for Settings. People can change these in
  Settings, and every key cap and tooltip shows the current binding. In the
  composer, Enter sends and Mod+Shift+Enter opens Send as Best of N.
- Settings is one fixed-size dialog laid out like the window: a canvas
  sidebar with a search field and the sections under four headings (Agents,
  Workspace, Tools, App), and the open section on a surface island inset by
  the gutter. The island starts with a breadcrumb (heading, then section)
  and the close button. Search matches section names and the words people
  use for them, Enter opens the first match, and Escape clears the field
  before it closes Settings. Each section is titled groups of setting rows:
  the label and a short description on the left, the control on the right.
  Switches are square-cornered and neutral: on is a light track, not the
  accent.
- Settings > Appearance > Sidebar customizes the sidebar, beside a live preview
  drawn with the sidebar's own rows and sample chats. The toolbar and each chat
  are Line 1, Line 2 and so on, plus Hidden, and dropping a piece under the last
  line starts a new one. Drag a piece, or use the arrow keys, to move it; click
  it to hide or show it. A menu on each toolbar button puts a box around it or
  not and makes it long, with its name, or short, only its icon. A line has one
  long button: picking another makes the first one short. Until one is
  picked, it is the search or the first on the line, and the search, New chat and
  Add project have a box. A short search opens when it is clicked. The time sits before the
  state. The
  sidebar itself keeps only its two list buttons. Until a person moves
  something, each grouping shows its usual lines. The title stays on the first
  line, and the state always shows. States are colored words; only Needs input
  is filled, because it waits on the person. The open chat is grey in every
  theme. Done, at the foot, holds chats whose pull request merged or
  closed and ones marked done from the row, with Undo for a few seconds.
  Writing in a done chat brings it back. An unread reply says Finished, so
  Done means one thing. A tint never takes sidebar text
  below 4.5:1.
- Settings > Mobile works like an IDE's device manager: the devices with
  their state and Boot or Shut down, the device frame, graphics card (not on
  Linux) and agent switches,
  then the Android SDK location and each tool it needs, and iPhone
  simulator support.
- Settings > Providers is one box: every agent in a list on the left (logo,
  name, a dot and its state; ready ones first, then the ones that need a
  sign-in, then the ones not installed), and the picked agent on a white block
  on the right: its header with version and path, accounts, plan limits, and
  its own settings. Arrow keys move through the list. The sidebar usage and
  compacting settings follow under the box.
- The Mobile panel's bottom bar has three clusters: Type text and Open URL
  on the left, the system buttons (Back, Home, Recents) centered in a well
  like a phone's navigation bar, and Rotate, Save a screenshot, and the
  More menu on the right. Shut down is an icon button in the toolbar, and
  the reason for screenshots mode is a caption under the device.
- A device popped out of the Mobile panel opens in its own window, so the
  person can watch the app beside the chat. Its slim title bar holds the
  device name, the zoom switch, Compact window (hides the bottom bar and
  shrinks the window by its height), and Keep on top (a pin). The pin, the
  compact choice, and the window's place and size are remembered per
  device; a place no longer on any display is dropped and the window opens
  centered.
- Agents ask before they act on a mobile project. Their commands and
  AGENTS.md or CLAUDE.md changes appear as cards above the device, and
  nothing runs until the person clicks Run in terminal or Write. Those
  buttons arm only once a card has been still for a moment, and a long
  command sits collapsed behind Show all, button off, until the person
  has read it in full. The toolbar's Project check opens one view per
  worktree, named for its branch: its dev server, toolchain, packages,
  and what a failed build log means.
- Integrations Browse shows connectors and plugins as cards one step above
  the island: logo, name, publisher, a two-line description, then a footer
  with the action. Card buttons stay neutral; the accent is kept for the
  final step. Install, Connect with a token, and a browser sign-in open the
  card across the row in place. Install lists what the plugin adds (skills,
  MCP servers, prompts, actions) and where it comes from before Install. A
  sign-in shows what to do in the browser, the code when there is one, Open
  again, and Cancel, on an accent-edged panel.
- MCP servers are one list shared by every agent. Each row leads with its
  switch so a server can be turned off without losing its setup, and the
  command line sits under the name in mono because it is what people check.
- Every control has hover, active, focus-visible, and disabled states. All
  focusable elements share one focus ring; text fields replace it with an
  accent border and a soft glow. The composer as a whole lifts to the overlay
  fill and takes the same glow while anything inside it has focus. Panel
  resize handles show an accent line on hover.
- Stopping running work uses one control everywhere: the agent tile header,
  the composer during a turn, and Cancel on a booting device. It is a raised
  pill (round when it has no text) with a small square inside a ring. The
  ring turns in the Working blue while the work runs and stays still for an
  idle agent. Pointing at it turns it red, and after a click the ring speeds
  up until the work has ended. Menus use the same ring-and-square icon for
  Stop agent.
- A dialog that warns before something is lost uses `WarningDialog`, in the exact middle of the window: the icon sits in its own slanted piece cut
  from the bottom left corner, with an even 4px gap around it, so the question and its text share one left edge.
  Red means something is deleted or overwritten, with a red button; amber means work stops and nothing is deleted,
  with a black one. Delete agent, Close agent, Keep this run, Restore files, and every `ConfirmDialog` that is not
  "primary" use it, so removing the same thing looks the same wherever it starts. No other dialog takes the shape
  (the step card shares its slanted pieces, without the warning icon), so seeing it always means "check this first". Removing one entry from a settings list, such as a prompt or an MCP
  server, keeps its buttons in the row.
- The app's own warnings (Quit while agents work, Stop or Delete a sandbox or cloud server, Stop ZLI on a host) show in
  the window the same way, with the machine's ID or the command in mono under the text. A system dialog asks
  instead when the window is hidden, frozen, or crashed. Permission to connect to a machine, install on it, or create
  one stays in a system dialog.
- Dialogs trap Tab, give focus back when they close, and close on Escape or a
  click outside.
- Pickers open above their trigger when there is room, focus the selected
  option, move with the arrow keys, Home, End, or a typed letter, and close on
  Escape, Tab, a pick, or a click outside, giving focus back to the trigger.
  Long lists can sort options under small dim group headings; arrow keys move
  straight across groups.

## States

- Empty states say what is missing and offer the action that fills the view.
  They lead with a bare icon rather than an icon in a box, and the action's
  shortcut lives in its tooltip.
- Loading states name what is loading next to a small spinner. There are no
  skeletons for data that does not exist yet.
- Errors appear next to the thing that failed: a banner in the panel for file
  conflicts and page load failures, inline text under a form for command
  errors. They say what happened and what the person can do next.
- While the runtime starts, the shell shows that it is connecting. A window
  opened without the desktop bridge explains how to start ZLI properly.

## Motion

Motion is limited to hover and focus feedback, a slight press on buttons,
resizing, chevrons, status spinners (including the Stop ring), and one entrance: dialogs and the command
palette fade in and rise 4px over 150ms so they read as part of the same
window. Durations stay between 100 and 160ms. There are no decorative loops.
With reduced motion turned on, transitions and animations are switched off,
and entrances land straight on their final state. Status spinners keep
turning, slowly, because they carry meaning.

A warning dialog's icon sends out two rings once as the dialog arrives, under a second in all, to point at what
is about to be lost. They never repeat, and reduced motion leaves them out.

A chat background picture shown in ASCII ripples around the pointer, as hover
feedback the person can switch off. It repaints only the characters near the
pointer and stops 2.5 seconds after the pointer rests, so it never loops behind
a chat being read. Reduced motion keeps it still.

The first-run intro (`welcome/WelcomeIntro.tsx`) is the one longer entrance.
It plays once, on a fresh install: the ZLI tile scales in, its Z is drawn,
"Welcome to ZLI" rises in word by word, and a hairline fills as ZLI looks for
agents, the GitHub CLI, and past sessions. The bar is real progress, not a
timer, and Get started appears once those checks answer (after 1.6s at the
earliest, 6s at the latest). Nothing in it loops. The setup steps after it
enter with a 6px rise, and their tiles stagger by 30ms.

Buddies (the agent and chat avatars, `teammates/BuddyAvatar.tsx`) are the one
place with character motion, and it is a status signal like the spinner: a hop
when a task arrives, rocking while a step runs, a sway while thinking, two hops
when the agent needs the person, a spin when a turn ends, a shake on failure, a
nap when stopped. Below 40px (sidebar, room chips, mention picker, menus) a
buddy is drawn as a face tile: a rounded square in its color with chunky
cursor eyes, because a whole body at that size is mostly outline and a column
of shapes reads as noise. Tiles only hop and blink their cursor eyes; they do
not rock, sway or spin. The whole buddy appears from 40px up (empty chat at
92px with a soft light in its color, the teammate picker), where a resting
buddy breathes and glances around; in lists it holds still and blinks once on
hover. The Animate teammates setting and reduced
motion stop all of it, and the eyes and mouth still show the mood.

