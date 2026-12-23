# Node relay release checklist

Keep public rollout on hold until the release owner records a date, operator, build digest and
evidence for each check in the private release record. Missing provider reports count as unverified.
This checklist does not enable monitoring, patching or notifications on the host.

## Read the signals

The Node entry point writes one `relay_metrics` JSON line per minute, even when idle. Collect stdout
and stderr: warnings go to stderr. `windowMs` is elapsed time, not a timestamp. Use the collector's
UTC timestamp. Each window starts fresh; a restart loses the unfinished window. The Worker deployment
does not emit these records. There is no metrics HTTP route.

| Field | What it measures | Warning in one window |
| --- | --- | --- |
| `activeConnections` | Open or closing WebSockets at sample time, including control sockets | `connections`: at least 80% of `maxConnections` |
| `sessionSuccesses` | Phone sessions that reached the desktop's first frame, not proof of authentication or delivery | See failures |
| `sessionFailures` | Phones refused by a room (`refusedPhones`) plus sessions that ended before a desktop reply | `failures`: at least 20% of successes plus failures, with at least 10 outcomes |
| `refusedUpgrades` | Requests rejected by Node relay admission checks before WebSocket setup, separate from session failures | Compare with baseline and proxy errors |
| `desktopReconnects` | Valid claims replacing another control socket. Disconnects followed by fresh claims and phone retries cannot be attributed without tracking clients | Compare with baseline |
| `meanFirstReplyMs` | Mean time from phone admission to first desktop frame, null without successes | `slow_reply`: at least 3,000 ms |
| `cpuPercent` | Process CPU time per elapsed time, 100% per core | `cpu`: at least 80% of one core |
| `rssBytes` | Resident process memory | `memory`: at least 80% of `memoryLimitBytes` (Node constraint, or 1 GiB reference if unknown) |

## Before opening access

- [ ] Name the on-call operator and backup. Restrict log access, cap retention and storage, and verify
  deletion. Check proxy, platform and application logs separately. Keep only aggregates for monitoring;
  exclude addresses, hashes, request paths, room and session IDs, credentials, reasons and frame contents.
- [ ] Send a test notification to both operators and confirm receipt. Route three consecutive windows
  with the same warning or three minutes without records to on-call. Configure separate host alerts for
  CPU, memory and disk at 80% of actual allocation for five minutes, and immediate alerts for out-of-memory
  kills, repeated restarts or service loss. Compare thresholds against beta load and record adjustments.
- [ ] Verify the public hostname, served chain, expiry and successful automatic renewal history or staging
  rehearsal. Set certificate expiry notifications at 30 and 14 days, page at 7 days or on renewal failure.
  Confirm the new certificate is served after renewal, not just present in storage.
- [ ] Inventory named admins and automation across hosting, SSH, DNS, registrar, TLS, CI, registry and
  logging. Record owner, privilege, MFA, last review and rotation deadline, never key values. Remove stale
  grants. Verify emergency access. Rotate on departure, suspected exposure or expiry; verify replacement
  access before revoking old grants in a planned rotation. Confirm revocation and audit events.
- [ ] Verify automatic OS security updates with the last successful install, next scheduled run, failure
  notification and pending reboot state. Check provider-managed layers separately. Verify the running
  Node and proxy image digests against patched releases; host updates do not refresh containers. Rehearse
  rebuilding, testing and rolling back images and the relay bundle in staging.
- [ ] Have an independent reviewer assess the release candidate's pairing, encryption boundaries,
  privacy, access controls and operational recovery. Record scope, findings, owners and retest results.
  Block release on unresolved critical or high findings.
- [ ] Run a closed beta on physical iOS and Android phones with the candidate desktop. Record OS and
  build versions, network type, outcome and recovery time, not pairing codes or chat data. Require both
  platforms to pass desktop approval and rejection, LAN to cellular and back, two-way messages off LAN,
  background/resume, desktop sleep/wake, relay restart, revocation and disabled-relay LAN use. Block on
  unexpected access, lost pairing after interruption, duplicate actions or failed recovery.
- [ ] Rehearse the incident and recovery steps below on staging. Save the prior verified package,
  image digests and configuration revision outside the host. Confirm an operator can restore them.

## Incident, rollback and verification

1. Acknowledge the alert, assign an incident lead, freeze deployments and record UTC onset, impact,
   aggregate windows and last change. Notify support and set the next update time. Escalate suspected
   exposure immediately to the security and privacy owners; restrict evidence access.
2. Compare proxy availability, certificate status, restart history, host pressure and application
   warnings. Offline desktops can raise failure counts without a relay outage. If service integrity is
   uncertain, isolate the affected deployment, revoke suspect access and use a trusted replacement host.
   Advise users to stay on LAN rather than weakening TLS or pairing checks.
3. For a regression, restore the verified prior bundle, matching configuration and runtime image.
   On Compose, from the deployment directory, recreate the relay with
   `docker compose up -d --force-recreate relay` after restoring those files and image references.
   On a managed host, redeploy the verified prior package with its recorded settings. Keep TLS storage
   intact. Restarting drops sockets and clears in-memory budgets; do not restore live session data.
4. Verify the running digest, DNS and served TLS chain. Require `GET /health` to return `200` with `ok`
   and `/metrics` to return `404`. Confirm an already paired physical phone reconnects over cellular
   and exchanges messages in both directions. Confirm a revoked device stays blocked and LAN still works.
5. Check at least three fresh windows under traffic against the pre-incident baseline and confirm alerts
   clear. If checks fail, keep rollout paused and escalate to the hosting or release owner. Otherwise
   restore traffic gradually, notify users, and record recovery time, cause, follow-up owners and deadlines.
