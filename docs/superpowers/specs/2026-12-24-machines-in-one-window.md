# Machines in one window

A new chat can run on this computer, in a sandbox, or on another computer that has ZLI, and a chat can be
handed from one machine to another, all inside the one ZLI window. When a chat is handed over, ZLI asks
which agent carries it on only when the other machine cannot be shown to use the same account.

## One window, not a new app

Opening a machine used to switch the whole window to it, which reloads the page and reads like a new ZLI.
Instead, the local window keeps its sidebar and chats, and a machine opens in a **frame** beside them:

- The frame loads the app's own page, `index.html?machine=<id>`, same origin, so the same protocol and CSP
  cover it. `NavigationPolicy` allows only that one address as a subframe, and the CSP lets the app frame
  itself (`frame-ancestors 'self'`).
- The preload does not run in subframes, so the parent page's preload builds a bridge for the machine and
  hands it over by reference: `window.zli.machine.frame(id)` returns the identity and a full bridge, the
  parent page keeps them on `window.__zliFrames`, and the frame's first module copies its bridge to
  `window.zli` before anything else runs. `machineStorage` then namespaces the frame's saved state by
  machine, as it already does for a switched page.
- The frame bridge is the remote bridge the switched page already gets (local-only features removed), with
  a machine-scoped runtime: dispatch, projection, events, and terminals cross on `zli:machineframe:<id>:…`
  channels that carry the machine id instead of relying on the window's epoch. `MachineSwitcher` keeps a
  watch set of framed machines and forwards their projection and terminal messages while the window shows
  this computer; a whole-window switch clears the set.
- This is routing, not a security boundary. The frame is the app's own code on the same origin, so that code could
  reach the parent's bridge. What keeps a machine apart is that its data is only ever drawn as data, never run, and
  that the main process and the other machine check every request.
- A draft opened on a machine stays in the main process until that machine's page has it in a message box, so
  going to another machine first does not lose what was typed.
- The window keeps its own sidebar. Chats of every machine are in its one list, each with its folder and a small
  tag for the machine, and a click opens one in the frame. The All activity menu narrows the list to one machine
  and gives its state. A banner with Reconnect shows only when the link drops. Going back keeps the page loaded,
  so opening the machine again is instant.
- The frame runs that machine's workspace with its sidebar closed. Everything inside the frame (settings, setup approvals, agent
  trust, files, changes, terminal, chats) works as it does on that machine, because it is that machine's
  runtime answering.

## Where a new chat runs

A This computer picker sits on the start screen and in the row under a new chat's message box. It lists This
computer, each sandbox and SSH host, each paired computer, and Add a machine. Picking a machine sends the project there first when it is not there already,
then opens the machine's frame with an arrival that starts a draft in the landed worktree with the typed
text. The person sends the message there, so models, accounts, setup, and trust are all that machine's own. A
project that is new there asks once whether agents may work in it, as every new project does.

Sending a project without a chat reuses the move protocol with a folder-only variant: `describe-folder`
(worktree, no chat), `pack-folder` (locks the folder, not a thread), and `open-folder` on the destination
(worktree import and setup, no thread). The same consent, free-space, and undo rules apply.

## The account question on hand-off

A moved chat names the account its thread uses; the destination's probe answer lists the accounts it holds
for that provider. Same provider and same e-mail means the same account, so the move goes on without asking
about the agent: the line says which agent and account continue it. Otherwise the picker asks, with the
reason: a different account is signed in, the agent is missing or signed out, or ZLI cannot read the
account (an API key, or an agent whose files hold no readable e-mail). The choice then names the account it
starts.

## What stays out

Attach-window, mobile devices, connected apps, and buddies stay local to this computer inside a frame, as
they already do on a switched page. Notifications and the Browser panel now cover SSH and cloud machines, see
`2026-12-25-sandbox-setup-and-long-work.md`. A machine whose ZLI is older than the folder send refuses it with the existing "stop it and start it there" message. Whole-window switching stays
in the code but nothing picks it on its own anymore.
