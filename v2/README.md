# ZLI V2

ZLI V2 is the clean Electron rebuild. The desktop shell owns the secure window, embedded Chromium views, preload bridge, and local runtime process; the renderer communicates through typed contracts and the server owns durable projections, PTY sessions, Git worktrees/review, structured providers, and diagnostics.

## Grok Build

Open **Settings > Providers > Grok Build**. If the unified Grok CLI is already signed in and ZLI has no SDK login, the **Grok CLI** row lists that account's models and runs chats through the CLI. ZLI does not copy its credentials. Otherwise, choose **Sign in** to use the bundled SDK without installing a CLI. `CURSOR_API_KEY` takes priority over the SDK browser login. Use **Add account** for a separate browser login or API key.

Changing accounts or signing out stops that login's SDK sessions but keeps chat history. Existing Cursor CLI sessions still need their original CLI to resume. Existing Grok CLI conversations and accounts stay on disk. To offer the older Grok CLI alongside Grok Build, set `ZLI_LEGACY_GROK_CLI=1` before starting ZLI. Its `XAI_API_KEY` does not sign you in to Grok Build.

## Project file: zli.json

Put a `zli.json` at the root of a repository to share worktree setup with the team. ZLI reads it from the project folder every time it creates a worktree, so edits apply to the next one without a restart.

```json
{
  "version": 1,
  "worktree": {
    "copy": [".env", "apps/web/.env.local", "config/*.local.json"],
    "setup": ["pnpm install --frozen-lockfile", "pnpm run db:migrate"]
  }
}
```

- `worktree.copy` lists files, folders, or globs, relative to the repository root, to copy from the main checkout into each new worktree. Typical use is ignored files such as `.env`. Paths must stay inside the repository: absolute paths, `..`, and `.git` are rejected, symbolic links are never copied, and a file that already exists in the worktree is left alone. Globs do not look inside `.git` or `node_modules`. At most 500 entries are copied.
- `worktree.setup` lists commands that run in order inside the new worktree, each in its own terminal in the terminal drawer (`bash -lc` on macOS and Linux, `cmd.exe` on Windows, the same shell npm scripts use). Setup stops at the first command that exits with a non-zero code, pauses agents queued for that worktree, and shows which command failed with **Retry setup** (resuming from the failed step without rerunning commands that already succeeded), **Setup output**, and **Continue anyway**.

Setup commands run with your permissions, so ZLI asks before running them. The dialog shows the exact commands and offers **Run once**, **Always run for this project**, or **Skip setup**. "Always" is remembered for that exact list of commands: if `zli.json` changes them, ZLI asks again. Until you answer, the worktree shows "Needs approval" and agents waiting for it do not start. If ZLI closes while setup is waiting or running, pending approvals stay waiting after restart and interrupted runs stay paused at the interrupted step so you can resume or continue anyway without silently rerunning side effects (and if `zli.json` changed, ZLI asks for approval again). After setup succeeds, is skipped, or you choose **Continue anyway**, queued agents start.

An invalid `zli.json` never blocks work. ZLI creates the worktree without copying or running anything and shows the problem, naming the field that failed. A `.worktreeinclude` file is still honored and is applied before `zli.json`.

### Saved prompts

`zli.json` can also share prompts with the team:

```json
{
  "version": 1,
  "prompts": [{ "name": "Review checklist", "prompt": "Review the diff for missing tests and unclear names." }]
}
```

Type `/` at the start of a message to pick one: the list narrows as you type, arrows move, Enter inserts it. **Saved prompts** in the message box's **+** menu opens the same list. Prompts you keep for yourself are saved on this computer under **Saved prompts** in the command palette, where you can add, edit, and delete them; the prompts from `zli.json` are shown there read-only.

## Best of N

Best of N sends one message to several agents at once, each in its own worktree, so you can compare what they did and keep one.

- **Send as Best of N**: type a message, then open the menu on the Send button (the chevron) or press Ctrl+Shift+Enter (Cmd+Shift+Enter on macOS). Pick 2, 3, or 4 runs (3 by default). Every run starts as the chat's own agent and model with your message as written. **Different approaches** asks each run to work a different way (smallest change, best design, tests first, edge cases), **Different agents** gives each run another installed agent, and **Last used** repeats the runs you started last. You can also set the agent, model, and approach of each run. Once you have kept a few runs, the lists say how often each agent and model was kept in this project. **Start runs** creates one worktree per run from the chat's worktree as it is now, including uncommitted changes, and sends the message to each.
- **Try N ways**: hover a message you already sent and pick **Try N ways**. The runs start from the files as they were before that message, then send it again.

Each run gets a branch named after the chat's branch, `<branch>-run1` to `<branch>-runN` (with a number added if those names are taken). In the sidebar the runs are listed under the chat they came from, with a Run badge and a live Running, Done, or Failed status. The chat they came from shows one live lane per run: its steps as ticks on a shared time line, what it is doing now, and how long it has worked. Click a lane to open that run. When every run has finished, a notice appears; **Compare** also opens while they work.

Compare lists the runs one per row: agent, model, and approach, status, time, cost when the agent reports it, tokens, files changed with added and removed lines, and the checks the agent ran. It marks the fastest, cheapest, and smallest run when the numbers are known. Below, pick a file to see what every run did to it side by side; runs that made the same change share a column. **Answers** shows what each run said.

**Previews** shows every run's app side by side in the desktop app, at desktop, tablet, or phone width. **Start all previews** runs one command in each run's worktree, found in `package.json` or asked for once. The first app keeps the project's usual port, and each of the others gets a free one through `PORT`, unless another dev server is already running, when they all do. If another program holds the usual port, ZLI starts that preview again on a free one. If your tool does not read `PORT`, write `{port}` in the command where the port goes, such as `npm run dev -- --port {port}`. Each page has its own cookies and storage, so runs do not share a login. If a command stops early, its last output shows in the page's place.

- **Run the same check** runs one command, such as your tests, in every finished run's worktree and shows which ones pass. ZLI finds it in `package.json` or asks once.
- **Ask a blind reviewer** starts a separate read-only agent, the same one as the chat's. It reads every run's changes by number, without the agents' names, and says which to keep. For a run that changed no files, it judges the written answer. It does not look at the previews. It uses tokens like any other chat, and its chat is removed once it answers.
- **Hide agents** hides who made each run, so you can judge the work first.
- **Keep parts** keeps one run and brings in files from the others.
- **Keep this one** asks once, then deletes the other runs together with their worktree folders and branches, including uncommitted changes and commits that exist only there. The kept run becomes an ordinary chat.

## ZLI Mobile

The Mobile panel (Mod+Shift+M) shows Android emulators, Android phones over USB, and, on a Mac with Xcode, iOS simulators. You can boot them, watch the screen, and tap, swipe, scroll, and type. Agents drive the same devices through the zli-mobile tool, and the panel shows who holds each device. On Windows and Linux, Android is the only platform; the panel can download and set up the Android emulator for you.

The toolbar's **Project check** reads the current agent's worktree and reports its dev server, toolchain, packages, and what a failed build log means. When an agent wants to run a command there or change AGENTS.md or CLAUDE.md, a card appears above the device, and nothing runs until you click **Run in terminal** or **Write**.

Unit tests use fake drivers. The checks that need real hardware are in [apps/web/src/mobile/MANUAL_TEST.md](apps/web/src/mobile/MANUAL_TEST.md).
## Remote machine over SSH

Settings → Machines lists **This computer** and one Linux server you reach with SSH. The project card's machine row shows which one the window shows and switches between them. Only one machine is shown at a time. Switching reloads the window; the other machine keeps running.

**Add a machine** in one of two ways:

- **By address**, such as `dev@203.0.113.5` or `dev@box.example.com:2222`. ZLI makes its own key (`ssh/id_ed25519` in the app data folder) and writes its own `ssh/config` for these machines; your `~/.ssh/config` is not touched. After you check the host key (see below), ZLI asks for the account's password once, sends it only to a host whose key matches, and uses it to add ZLI's public key to `~/.ssh/authorized_keys` on the host. The password is not saved anywhere. From then on ZLI signs in with its key. To revoke access, delete the line that ends in `zli@<your computer name>` from that file.
- **By Host name** from `~/.ssh/config` (such as `devbox`). ZLI uses your own keys and settings through OpenSSH, so load your key into ssh-agent first.

ZLI stores the machine name, address, and launcher command in `machines.json` and nothing else. Every connection after setup runs with `BatchMode=yes`, so ssh never prompts.

**What ZLI runs.** Every SSH call is `ssh <host> <launcher> <verb>`, where verb is `status`, `start`, `stop`, or `connect`, or, on a host ZLI installs itself on, `ssh <host> sh -s` with one of two fixed scripts on stdin (see below). Each call turns off agent forwarding, X11, port forwarding, tunnels, GSSAPI delegation, local commands, and connection sharing, and runs ssh with only the environment variables it needs, so API keys in ZLI's environment cannot reach the host. The runtime on the host listens on 127.0.0.1 only; ZLI reaches it through `connect`, which relays over the SSH session's stdin and stdout. No port is opened or forwarded. The runtime's token never leaves the host: `connect` adds it on the host side.

**Host keys.** ZLI checks host keys strictly. An unknown host does not connect until you open **Check host key**, compare the fingerprint with one you read on the host itself (`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`), and paste it. ZLI then adds that key to its own `ssh/known_hosts` file in the app data folder; your `~/.ssh/known_hosts` is read but never edited. A changed key always fails, and ZLI never replaces a key that is already known.

**Approval.** ZLI asks in a system dialog before the first connection in each run of the app, before installing itself on a host for the first time, and before every start or stop on the host, and shows the exact command or the files it writes.

**Disconnected or stopped.** *Disconnected* means the SSH link dropped; the runtime and its agents keep running on the host, and **Reconnect** shows the same chats, history, and files. *Stopped* means the host says no runtime is running; **Start on host** starts one. Closing ZLI or disconnecting never stops the host's runtime; only **Stop ZLI on host** does.

**Kept apart.** Requests carry the epoch of the page that made them, and the main process drops requests from a page loaded for another machine. Each machine's page keeps its own saved state (drafts, branches, unread marks), because a folder path gives the same project id on both machines. Theme, layout, and saved prompts are shared.

**Not available on a remote machine** (turned off, never run on this computer instead): the Browser panel, Mobile, Open in, screen captures, attachments from this computer, accounts and sign-in, connected apps and MCP servers, plugins, skills, cloning, buddies, goals and huddles, support bundles, and notifications for the host's chats. The desktop app and the launcher both refuse any command outside an allowlist, so commands added later stay local until reviewed.

### Prepare the host

The host needs Linux (x64 or arm64, glibc 2.28 or newer), Node.js 24, and git. ZLI installs the rest itself.

**Automatic install (the default).** On connect, ZLI runs a read-only check over SSH: the host's OS and processor, every Node.js it finds (including nvm, Volta, fnm, asdf, and mise folders, which non-interactive SSH shells often leave off PATH), and the version of ZLI installed there. The first time, ZLI asks, then sends two files over the same SSH session: `zli-host.js` and the terminal add-on for that processor. The host checks each file's SHA-256 against the copy on this computer, runs `zli-host.js` once, and only then moves it into `~/.zli/host/<version>/` and writes `~/.zli/bin/zli-remote`, which runs it with the Node.js the check found. Everything is owned by your user at mode 700/600; nothing runs as root and nothing is downloaded on the host. A failed check removes the new files and leaves the installed version as it was. When ZLI updates, the next connect updates the files without asking; the runtime already running keeps its version until it is stopped and started. The last three versions stay on the host.

**Agents on the host.** Settings → Machines lists each agent on the host you are viewing, with **Install** and **Sign in**. Both open a terminal on the host and run the agent's own command, so sign-ins are saved on the host. Nothing from this computer is copied there.

**Setting it up yourself.** Turn on **I set up ZLI on the host myself** when adding the machine, and ZLI never installs or updates files there. You need ZLI's host file. A build (`pnpm run build`) writes it to `apps/desktop/dist/host/`: `zli-host.js` holds the launcher, runtime, and terminal daemon, and `linux-<arch>/pty.node` is the terminal add-on for each kind of host. CI compiles the add-ons with `scripts/host/build-pty.sh`; to build one locally, run that script in Docker as `.github/workflows/v2-desktop.yml` does. Copy both to one folder on the host, with the add-on at `build/Release/pty.node` beside `zli-host.js`. Then put a launcher on the PATH of non-interactive SSH shells, for example `~/bin/zli-remote`:

```sh
#!/bin/sh
exec node /opt/zli/zli-host.js "$@"
```

Or give its full path in **Launcher on the host**. Data lives in `$ZLI_REMOTE_HOME`, else `$XDG_DATA_HOME/zli-remote`, else `~/.local/share/zli-remote`, with the folder at mode 700 and its files at 600.

## Verify locally

From this directory:

```sh
pnpm install --frozen-lockfile
pnpm run verify
pnpm run build
pnpm run desktop:pack
```

The repository currently requires Node 24.22.1 or a newer 24.x release. The local Electron binary must be installed by pnpm before packaging or running the Electron journeys.

## Electron journeys

The Playwright suite covers the real desktop boundary: Git worktree creation, the deterministic structured-provider harness, embedded Chromium restoration, review commit/merge, runtime-process reconnect, and legacy snapshot import.

Bash:

```sh
ZLI_RUN_E2E=1 pnpm run e2e
```

PowerShell:

```powershell
$env:ZLI_RUN_E2E = "1"
pnpm run e2e
```

The integration workflow runs these journeys on Windows, macOS, and Linux before packaging. The mock provider and test-only runtime controls are enabled only by explicit `ZLI_TEST_*` environment variables and are never used by production startup.
