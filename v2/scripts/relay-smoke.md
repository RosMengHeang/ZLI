# Relay availability check

Run from `v2` with the workspace Node version and dependencies already installed:

```sh
node scripts/relay-smoke.mjs
```

This runs once against a temporary loopback relay. Tests also use loopback.
Only an operator authorized to send synthetic traffic to `wss://relay.taxzy.dev`
should run the public check:

```sh
node scripts/relay-smoke.mjs --public
```

Each run creates a fresh room, desktop identity and phone. It pairs over the
encrypted protocol, verifies a `thread.send` acknowledgement, disconnects,
resumes with the new phone credential and verifies another chat. Only the relay
leg goes outside the machine in public mode. The gateway and synthetic runtime
listen on ephemeral loopback ports. No agent runs and no project is opened.
The temporary store is removed on normal exit. Use a dedicated unprivileged
account with private temporary storage, no production credentials and no debug
logging. A hard timeout can leave `zli-relay-smoke-*` in that account's temp
directory. Treat it as private.

## Scheduling and alerts

Nothing is scheduled by default. After a successful manual run, configure one
authorized monitoring host to run the public command every five minutes with
`v2` as its working directory. Use an absolute Node path, skip overlapping
runs, set a 90-second scheduler limit and wait until the next interval to retry.
Disable the job to stop public traffic. No relay configuration change is needed.

For a Linux monitoring host, `relay-smoke.service` and `relay-smoke.timer` are
opt-in systemd templates. They expect a read-only checkout with dependencies at
`/opt/zli/v2` and the workspace Node version at `/usr/bin/node`. Check both
paths and run the service once before enabling its timer. Use only one scheduler.
Forward the service journal and failed unit events to the private alert channel.

Record the JSON result and exit status. Exit 0 means success, 1 means failure,
2 means invalid arguments and 3 means a certificate alert on a successful check.
Alert on two consecutive failures or no result
for 15 minutes. Check `failedAt` first. Compare `timingsMs` and `totalMs`
across successful runs; the timings exclude loading the runner. A loopback
pass alone says nothing about the public endpoint.

On public runs `certificateDays` is the shortest remaining leaf certificate
lifetime in whole days observed during the verified WebSocket upgrades.
Warn at 30 days, escalate at 14, page at 7 and verify the value increases after renewal.
Alert separately on missing certificate data or failed connections: an invalid
or expired certificate can prevent the upgrade entirely. Never disable TLS
verification to make the check pass.
