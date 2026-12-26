# Sandbox setup and long work

What ZLI does between "I want a sandbox" and "the agent finished there". Contracts are in
`v2/packages/contracts/src/sandboxes.ts`; the main process side is `v2/apps/desktop/src/machines/sandbox/`.

## Long work

- `SandboxKeeper` watches each cloud machine's projection. While an agent works, it calls the service's
  `keepAwake` on a timer; when the work ends it lets the sandbox sleep again.
- ZLI has to be open and online to do this. After it goes away, a sandbox stays up for the last extension:
  about an hour, or 15 minutes on Daytona.
- Sprites, Upstash, Blaxel, CreateOS, and Agent37 have no way to be kept awake. ZLI says so when one is
  connected and when a sandbox is made. A refused extension shows as a notification and in the setup window.
- `AgentNotifier` handles remote projections with the rules it uses here: an alert is skipped only while
  ZLI has focus and that chat is on screen.

## Setup

- `SandboxSetupStore` keeps one setup per GitHub repository. Tokens and secret values are encrypted with the
  system keychain and never go back to a page, which sees only whether one is saved.
- `SandboxSetups` runs the steps over SSH: get the project, install packages, add secrets, run the commands
  in the project folder, limit websites. It stops at the first failure and shows that command's output.
- Secrets land in `~/.zli/env.d/<repo>.env`, mode 600, on the machine. Agents there can read them. Agents
  that were already running keep the old values until ZLI is restarted on the machine.
- What a step prints is deleted from the machine when the step ends. Only a failed step's last lines reach the
  window, with saved secrets taken out.
- A sandbox holds one GitHub token. The last project set up wins. Setting up a project without a token removes
  the sign-in ZLI made there and leaves other GitHub sign-ins alone.
- What the agent can reach on GitHub is what the token allows, so the form asks for a fine-grained token
  limited to chosen repositories.
- The website limit uses the service's own network rules: InstaBox, E2B, Daytona (Tier 3 and 4), Boat,
  Superserve, and CreateOS. Elsewhere the choice is not offered. A saved setup that
  has a limit keeps it there, and runs only after the person agrees to run without it on that machine. GitHub, package registries, and the agents'
  own services always stay allowed.

## Apps running there

- `RemotePreviews` reads the listening ports over SSH (`/proc/net/tcp`, or `lsof` on macOS) and leaves out
  ZLI's own. Opening one starts an SSH forward to a free local port. Nothing is made public.
- `MachinePreviewPages` draws one page per machine through `RunPreviews`. Its id comes from the machine and
  the port there, so a sign-in inside the app lasts while ZLI runs even when the local port changes.
- The page is a native view over the window, so the panel hides it whenever something covers its place, in
  the machine's own page or in the window around it.

## Checking it without a cloud account

`BOAT_API_BASE` points the Boat client at a local server. A container with `sshd` can stand in for the
sandbox: answer `/sandboxes`, `/sandboxes/:id/sshkey`, and the keep-awake `PATCH`. A source build also needs
`apps/desktop/dist/host/linux-x64/pty.node`, which release builds include.
