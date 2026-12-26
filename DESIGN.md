# ZLI interface direction

## Design read

ZLI is a local workspace for developers who run several coding agents at once.
The style is a light gray ground with one white work card floating on it, in the
manner of the product UIs collected on inspora.design. Groups inside the card sit
in a light well holding white blocks (card > well > block). Type is small (12 to
13px), numbers, paths, branches and timings are mono, status is a dot pill, and
progress is drawn as segmented ticks or pixel grids. Primary buttons are small
black pills; orange is the working color. Floating layers (menus, popovers, the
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
- There is one accent per theme (orange, `--zli-working`). It marks work in progress,
  keyboard focus, and the selected agent, and nothing else. Selected
  segments use a neutral raised fill, and selected choice cards get an accent
  edge, not a blue panel.
- Green, amber, and red mean process or Git state: running or ready, working
  or modified, failed or deleted. They are not decoration.

## Typography

- Inter and JetBrains Mono ship with the app as variable fonts
  (`@fontsource-variable/inter` and `@fontsource-variable/jetbrains-mono`),
  so every machine renders the same type. Segoe UI Variable, the system UI
  font, SFMono-Regular, Cascadia Mono, and Consolas remain as fallbacks.
- Monospace is used for paths, branches, diffs, timestamps, and terminal
  output. Code, diffs, the editor, and terminals turn ligatures off so
  operators such as `!=` and `=>` read as typed. The terminal measures its
  cells again once the bundled font has loaded.
- The type scale runs from 10.5px to 20px. Body copy and controls are 13px;
  dense lists and metadata use 11px to 12px. Tabular numbers are used wherever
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
  checkout, which never touches disk), which asks once in the row. A
  checkout stuck in Queued can still be forgotten.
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

ZLI Remote keeps the same ground: the canvas color, one card per group, the same
type ramp shifted up for arm's length, mono for branches and paths, and tones only
for process state. The Chats tab groups chats by what they need (Needs you,
Working, then Done folded behind its count) instead of mirroring the sidebar's
project tree; a folders view keeps that order for those who prefer it. Each chat
says what its agent is doing on a second line, and rows carry no floating buttons:
actions come from a swipe or a long press. Chats on the desktop's other machines
list under an "On <machine>" heading and open through the desktop with the
commands that machine accepts. In a chat the header is solid, and Approve and
Reject sit side by side above the composer.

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

## Mobile app

The phone app (`v2/apps/mobile`) is the same room seen from a pocket. It talks
to the desktop over Wi-Fi and follows everything above, scaled for a thumb.

- Colors come from `src/lib/palettes.ts`: the desktop's four themes (Light,
  Dark, Midnight, Tide), with Dark's islands lifted one step off the black
  canvas. A test holds every text step and state color to 4.5:1 on every
  ground of every theme. Settings > Appearance shows them as small pictures
  of each theme; System follows the phone and uses the chosen dark theme at
  night. All of it is kept on the phone.
- Icons are the desktop's Hugeicons, copied into `src/ui/hugeicons.ts` by
  `scripts/icons.mjs` so the app does not ship the whole set. A glyph means
  the same thing on both: the "..." menu, the stop ring, the steer arrow.
- Primary buttons are ink pills; blue only marks work in progress, focus,
  and a picked option. Status is a dot pill. Lists are white islands with a
  hairline edge on the gray canvas, and rows meet at hairlines.
- A bottom bar holds Chats, Buddies, PRs, and Settings. Buddies wears the
  small buddy face (a rounded tile with two bar eyes), filled when picked. A tab carries a
  number only for things waiting on the person. Opening an agent, a buddy,
  or a diff hides the bar; Back returns to the tab.
- Chats is titled ZLI, with New chat as its one header button; the paired
  desktop and connection live in Settings, and a banner speaks up only when
  the link drops. A project heading folds its chats away (chevron, name,
  and an amber dot when one waits on the person; no counts) and the phone
  remembers which are folded. Each project is one island with no branch
  headings: every chat reads like its own header, the agent's mark and the
  chat's name (with its status while it works, waits or failed), and under
  it the branch in mono with the branch's pull request chip on the right.
  Shells read the same way. Both have a "..." button, so Stop and Remove
  are in reach without knowing to swipe. A project lists five chats, then
  "Show N more chats". Stopped chats are left out without a note.
- Chats lists what needs the person first (requests, questions, agents at a
  usage limit), then each project's worktrees with their agents and shells.
  An agent row shows its mark, title and last line, its status only while it
  starts, works, waits, or failed, and one "..." button. The same menu opens
  from the chat header and a long press: Changes with its line totals,
  Terminal (the running shell or a new one), then Rename, Stop agent, and
  Remove agent. Nothing else floats on a row or a header.
- A chat's header is its name, then one line: the status dot and branch on
  the left, and on the right the branch's pull request as a small chip in
  its state's color ("#42"), with "+2" stacked on it when the chat's
  replies link other pull requests. One opens its page; several open a
  sheet listing them. The "..." menu says Rename chat.
- A chat shows its last three turns, with "Show earlier messages" above
  them. Each of the person's messages carries the time its turn started.
  A turn's steps are one quiet line (no card); while the turn runs that
  line says what the agent is doing and for how long, so status lives in
  one place. The reply that ends a turn has a small Copy under it, and
  code blocks have Copy in their header. Text stays selectable.
- A copied image comes in through "Paste image": in the + sheet, and as a
  button above the message box while one is on the clipboard, because a
  phone's text box cannot take a pasted image.
- A chat reads like the desktop's: the person's messages are right-aligned
  bubbles, replies are Markdown (headings, lists, tables, quotes, links, and
  code in sunken wells that scroll sideways), and each turn's tool steps fold
  into one mono line before the reply ("5 steps · 2 files +26 −9") that opens
  to the list and a link to that worktree's Changes. Requests, usage limits,
  and errors sit at the end as cards. Scrolled up, a round button jumps back
  to the newest message. Settings > Chat sets the text size (Small to
  Larger, previewed live), what Send does while an agent works, and whether
  tool steps start folded or listed.
- A chat has one logo, its own agent's, in the list and in its header. The
  agents that help it are a count ("2" beside a people icon), not more logos.
- Links wear their site's icon. A link to a page the agent read is a small
  numbered chip that matches the Sources list under the reply. Steps show
  the same sites as chips. A changed file's name opens its diff.
- Opened steps read as on the desktop: lookups fold into "Explored 3 files",
  an edit names its file with its line totals, and a command opens to its
  output in a well. Only a failed step takes red.
- Pictures keep their shape instead of being cropped. A tap opens the
  message's pictures on black in every theme: pinch or double tap zooms at
  the fingers, a swipe sideways turns to the next, a pull up or down closes,
  and a tap hides the bar. A video shows its first frame with a round play
  button, then plays in place with the system's controls.
- Code has the theme's syntax colors and folds past 28 lines. HTML and SVG
  have a Preview and Code switch. A page an agent made stands in the chat up
  to 460pt; dragging it moves the chat, and its corner button opens it full
  screen.
- The last reply has Regenerate beside Copy. Each of the person's messages
  has Copy and Edit under it; Edit puts the words back in the composer.
- The composer is one tall box: the text across the full width, then a row
  with + for photos, a rule, one Model chip, and Send at the end. While the
  agent works and nothing is typed, Send's place holds one red Stop; once
  the person types, it is Send again (queue or steer, as Settings says)
  with the other choice beside it. The Model chip
  carries all three choices at a glance: the maker's mark and the model,
  the three-bar reasoning meter, and the permission's icon (lock, shield,
  open lock in muted amber). Settings decides whether Send queues or
  steers.
- The model picker (`src/ui/ModelPicker.tsx`) is the one place those
  three are set: agent tabs when more than one is installed, that agent's
  models as a plain list with a check and a Default tag, Reasoning as a
  row of pills with the picked level's hint, and Permissions as a
  three-way switch with one line on what it allows. Picks apply at once;
  Done closes it. What cannot change mid-chat stays visible, dimmed, with
  the reason under it.
- New chat has the project in the middle: "What should we build in" in
  large type, then a pill with
  the folder and project name (tap to switch), and its path in mono. The
  header's two buttons on the right pick the project (folder) and the
  branch. Just above the box, one quiet line shows where it will work (the
  branch in mono and "In the project folder" or "New branch from main")
  and opens the same branch list. The box is the same tall one as a chat:
  +, the Model chip, and Send. Branch opens the
  project's real branches, read from the desktop and searchable: the
  checkout's branch works in the project folder, a branch with a worktree
  reuses it, any other branch (local or on origin) gets a new worktree
  that checks it out, and New branch makes one from the default branch
  with an editable name. Send starts the agent there and hands it the
  message and photos.
- The Buddies tab's header holds New group (people icon) and New buddy (the
  ink + button). A Buddies / Groups switch sits above the list; Groups
  lists each group like a chat, with its members' faces stacked.
  New buddy asks what the desktop's dialog asks: name, body, color, how
  Auto picks its model, and the most it may do, over a live preview of
  the body. New group asks a name, members (one marked Lead), and an
  optional project.
- A buddy chat opens under a name tag, as on the desktop: the buddy's body
  large in the middle with a name chip under it. Tapping it opens the
  details the desktop shows beside the chat: the body (tap it to change
  its body and color, as the desktop's look editor), the name (tap to
  rename), its focus, pills for its model and access (status only when it
  works, waits or failed), Message, then Activity (track record
  tiles with tick bars, by model, Upcoming routines), Library (new
  lessons to keep or skip, what it knows with Forget and Add, playbooks),
  and Settings (model, Auto level, most it may do, personality, weekly
  budget, Make Primary, Remove).
- A group chat opens like a buddy's: the members' bodies side by side in
  the middle of the top, each with its name, and the group's name in a
  chip under them that lists the members. Faces in groups are always the
  buddies' own pixel bodies, even small. It has the same paperclip as a
  buddy chat; the desktop saves the photos and lists their paths after
  the words. A group chat shows the person's message once with "To ..." under it,
  each answer under its buddy's face and name, and who is still on it.
  A message reaches the lead, or whoever it @mentions.
- Buddies wear their pixel bodies from 40pt up and the face tile below,
  exactly as on the desktop, with the eyes showing the mood and an amber
  dot when one needs the person. The Buddies tab reads like a messaging
  app: the Primary large in the middle with a star badge, then one flat
  line per teammate (face, name, time, the last thing said with its
  Markdown stripped). A blue dot marks a reply the person has not opened,
  amber one that waits on them; the phone remembers when each chat was
  last open. A buddy chat reads like the desktop's: your messages as soft
  pills on the right with their files under them, the buddy's replies as
  plain Markdown, a time between gaps of 15 minutes, and a round message
  box with a paperclip. Photos go as bytes; the desktop saves them and
  lists their paths after the words, as its own buddy chat attaches files.
- PRs follows the desktop's list: a filter (All, Open, Merged, Closed),
  then Open and Merged and closed with counts. A row is a tile tinted by
  where the pull request stands, the title and age, and a line with the
  word when it matters (Checks failed, Draft, Approved), the number, the
  project, and a small tick bar with passed/total. Branches with commits
  and no pull request come last under Ready to open. Tapping one
  opens the desktop's pull request panel on a phone: the title, a byline
  (square state chip, number, author, head → base, age), then Summary and
  Code tabs with +/− beside them. Summary has the description, the checks
  box (head line and passed count, rows with the desktop's check icons; a
  failed one opens the end of its log) and the comments. Code lists the
  worktree's changed files, each opening its diff. Merging and replying
  stay on the desktop.
- Settings starts with the paired desktop (its page holds the address,
  this phone's name, Reconnect now while the link is down, and Forget),
  then This phone (Appearance, Chat, Notifications), Agents (Usage,
  Providers), Buddies (Team), and About, each a page of its own as the
  desktop's sections are. Chat also sets what new chats start with (the
  last model picked, which can be reset, and their permissions).
  Notifications has a switch for each kind of alert: it needs me, it
  finishes, it fails or stops. Team is the desktop's team settings: pause
  all buddies, how Auto picks models, team work (new plans checked first
  or started at once, jobs at once and review rounds as - / + steppers),
  and notes about you. Each note shows who wrote it (you, or the buddy's
  face); a new one is typed on the island's last row, with sentence
  starts ("Call me...", "I work in...") as chips under it.
- Appearance > Bottom bar picks the standard solid strip or a glass bar that
  floats over the screen as a capsule. On iOS 26 and later the glass is
  Apple's own Liquid Glass (expo-glass-effect); elsewhere it is a blur
  (expo-blur) with a thin wash and a bright rim along the top edge. Glass
  is the default on iOS, standard on Android. Tabs are capsules on both,
  so the picked tab, a press and the focus ring are rounded, never square.
  Switching keeps the screen where it is (the same views stay mounted;
  only its bottom inset changes), eases the layout, and fades the new bar
  up into place.
  Changing tab slides one capsule along the bar to the new tab (a light
  spring) and fades the new screen up; with Reduce motion both are instant. Switches are
  the app's own: a rounded track that fills with the accent and a white
  knob, the whole row tappable. Status pills center their dot and word
  in the row.
- Touch targets are at least 44pt. Type runs a step larger than the
  desktop's so it reads at arm's length; paths, branches, diffs, and counts
  stay mono.
