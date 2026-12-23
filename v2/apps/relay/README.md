# ZLI relay

A small relay that runs on your own server or as a Cloudflare Worker. It lets the phone app reach the
desktop when they are not on the same network. It passes encrypted frames between the two sockets
and does nothing else.

The phone tries the local network first and uses the relay only when that fails. The relay is off
unless the desktop owner turns on Connect from anywhere in Settings, Phone access.

Before opening access, complete the [operator release checklist](OPERATIONS.md). It covers the Node
relay's aggregate logs, alert thresholds, recovery drill and real-device tests.

## What the relay can and cannot see

It sees: the room id, when each side connects and disconnects, the size of each frame, and the
network address of the phone and of the desktop.

It cannot: read traffic, change or invent frames, or pair a device. Every frame is encrypted and
authenticated between the phone and the desktop with keys the relay never holds. A pairing through
the relay also needs a click on Allow in the desktop app (120 s). A "not paired" close that comes
only through the relay is shown on the phone but never makes it forget its pairing.

The desktop opens no inbound port for the relay. It dials out to the relay and keeps the socket open.

## Close codes the phone sees

- 4404: no desktop holds the room, or it did not dial back in time. The app says the PC is unreachable.
- 1013: the relay is busy, restarting, over a limit, or out of its daily budget. The phone retries.
  "Relay daily limit reached." means the whole relay hit its cap for the UTC day.
- 4409: another desktop claimed the room. Only the desktop sees it, and it waits for its owner.

The desktop's own close codes (4000-4999) are passed on to the phone with their reason, cut to 120
bytes. Anything else from the far side reaches the phone as 1000. These codes are not
authenticated, so the phone treats them as hints: a "not paired" over the relay is shown but
retried.

## Limits

Defaults are in `src/RelayRoom.ts` (`DEFAULT_LIMITS`) and `wrangler.toml`.

- 4 phones waiting for the desktop to answer, and 8 sessions open, per room.
- Before the desktop first answers a session, the phone may send 8 frames and 256 KiB. Past that
  the session is closed. These frames are not counted against the daily budget.
- 150 000 forwarded frames per room per UTC day. After that, new sessions are refused with 1013
  until the next UTC day, and the desktop is told once. The local network is not affected.
- 30 requests per minute per connecting address (an IPv6 address counts by its /64).
  Requests over that get a 429. Any request counts, so probing costs the same as connecting.
- 2 000 000 forwarded frames per UTC day across the whole relay (`RELAY_DAILY_FRAMES` in
  `wrangler.toml`). Rooms report their counts to one `RelayCounter` Durable Object in batches of 64.
  Over the cap, new phone sessions are refused with 1013 "Relay daily limit reached."; sessions
  already open carry on.
- 8 MiB for one frame, 10 s to dial. A session is closed when either side has been silent for
  60 s. The desktop's control heartbeat counts for its side; a phone on the relay sends a sealed
  keepalive every 25 s, about 3 500 frames a day per phone.
- The desktop pings its control socket every 20 s. The Durable Object runtime answers those pings
  itself (`setWebSocketAutoResponse`), so an idle room does not wake for them; the room reads the
  last answer time when it next wakes or sweeps.

### Known gaps

- A distributed attacker (about 170 addresses over about an hour) can use up a room's daily budget
  through the desktop's counted replies. That denies relay service to that room for the day. The
  local network still works.
- The budget counter is saved every 8 frames, so an eviction can lose up to 7 counted frames. It
  can only under-count, by at most that much each time.
- Turning Connect from anywhere off and on again makes a new room. A paired phone learns the new
  room the next time it connects on the same network as the desktop; until then it cannot use the
  relay.
- The relay-wide counter is fed in batches, so it can run up to 63 frames per room behind, and an
  eviction can lose that many. The cap is a cost guard, not an exact count.

## Run it on your own server

Any small Linux server with a public address works. The relay only passes frames along, so 1 vCPU and 1 GB of memory is
enough. Caddy sits in front of it and gets and renews the HTTPS certificate.

1. Point a name at the server: an `A` record for `relay.<your-domain>` with the server's IPv4 address. If the DNS is on
   Cloudflare, set that record to "DNS only".
2. Allow ports 80 and 443 in the server's firewall, and install Docker with its compose plugin.
3. Build the relay from `v2/` on your own computer, and copy the folder over:

   ```sh
   pnpm --filter @zli-v2/relay build:server
   scp -r apps/relay/deploy <user>@<server>:zli-relay
   ```

4. Start it on the server:

   ```sh
   cd zli-relay
   echo "RELAY_DOMAIN=relay.<your-domain>" > .env
   docker compose up -d
   ```

5. Check it: `https://relay.<your-domain>/health` answers `ok`.

It starts again after a crash or a reboot. To update it, copy a new `relay.mjs` over and run
`docker compose restart relay`. Phones and desktops reconnect by themselves.

This version keeps the limits under "Limits" with these differences:

- A room may pass 5 000 000 frames a day, and there is no relay-wide daily cap, since nobody bills you per frame. Counts
  live in memory, so a restart clears them.
- At most 4 500 sockets at once. A desktop with one phone takes three, so that is about 1 500 people. Change it with
  `RELAY_MAX_SOCKETS` in `.env`.
- One address may hold a quarter of those (`RELAY_MAX_SOCKETS_PER_ADDRESS`) and open 600 a minute
  (`RELAY_UPGRADES_PER_MINUTE`), since an office or a mobile carrier puts many people behind one address.
- At most 256 MB waits in memory for sides that stopped reading. Over that, the connection holding the most is closed,
  and it reconnects.

In a local test held to 2 CPU threads, 1 500 desktop and phone pairs with an agent writing in each used about two
thirds of the CPU and under 1 GB of memory. At 3 000 the CPU was full.

Then go on with "Point the desktop at it".

## Run it on ServerOS

ServerOS runs its own HTTPS proxy on ports 80 and 443, so use only the relay there, not `compose.yaml`.

1. Build the relay from `v2/`: `pnpm --filter @zli-v2/relay build:server`.
2. Put `Dockerfile` and `relay.mjs` from `apps/relay/deploy` in one `.zip`, with both files at its top level.
3. In ServerOS, open the machine, press **Deploy service**, and upload the `.zip` under **Upload a folder or .zip**. The
   app listens on port 8787, and its health check is `/health`.
4. Under **Address**, keep the free address or pick **Your domain**. For a domain of your own, add an `A` record with the
   machine's IP address first.
5. Check it: `https://<address>/health` answers `ok`.

The limits above are set as environment variables of the app instead of in `.env`. This container has no memory limit of
its own.

Then go on with "Point the desktop at it".

## Deploy to Cloudflare

You need a Cloudflare account on a domain you own, with its DNS on Cloudflare. Use two-factor
sign-in on the account and a registrar lock on the domain: whoever controls either one controls
which server the app talks to. Everything here is run from `v2/`.

1. Sign in: `pnpm --filter @zli-v2/relay exec wrangler login`.
2. In `apps/relay/wrangler.toml`, set the rate-limit `namespace_id` under `[[ratelimits]]`. It is
   a number you pick, unique within your Cloudflare account. It ships as `"1001"`; change it if
   another Worker of yours already uses that one.
3. Add the custom domain to the same file. Cloudflare creates the DNS record on deploy:

   ```toml
   routes = [{ pattern = "relay.<your-domain>", custom_domain = true }]
   ```

4. Deploy: `pnpm --filter @zli-v2/relay deploy` (this runs `wrangler deploy`). The first deploy
   also applies the migrations that create the `RoomObject` and `RelayCounter` classes.
5. Check it: `curl -i https://relay.<your-domain>/` should return 404. The Worker only answers
   WebSocket upgrades on `/v1/...`.
6. In the Cloudflare dashboard, add a usage notification at 70% of your plan's included requests
   and Durable Object usage. Look up the current free-tier limits and WebSocket billing before you
   rely on them.

## Before you publish a relay URL

The app ships with the relay the ZLI project runs, `wss://relay.taxzy.dev`, so most people need none of this. A relay
of your own on Cloudflare runs on your account, and you pay for what it uses. Before you share its URL with anyone:

1. In the Cloudflare dashboard, set a usage notification for Workers requests and Durable Object
   usage, at a level you would want to hear about (for example 70% of what your plan includes).
2. If your plan has a spend limit or a way to stop paid usage, turn it on. On the free plan,
   Cloudflare stops the Worker when it runs out instead of billing you; check that this is still
   how it works for your account.
3. Set `RELAY_DAILY_FRAMES` in `wrangler.toml` to a number you are comfortable paying for in a day.
   It is the relay-wide cap above, and the room cap (150 000) still applies per desktop.
4. Remember that anyone with the URL can open sockets to it. The rate limit, the per-room limits
   and the daily cap bound what that costs you; they do not keep strangers out.

For a local try-out, `pnpm --filter @zli-v2/relay dev` runs `wrangler dev`. Without the rate-limit
binding the per-address limit is skipped.

## Point the desktop at it

Without any setting the desktop uses the public relay, `wss://relay.taxzy.dev` (`PUBLIC_RELAY_URL` in
`apps/desktop/src/remote/relayAccess.ts`), once someone turns on Connect from anywhere. To use your own, set
`ZLI_RELAY_URL` wherever the desktop is launched. It is read when the desktop starts:

```sh
ZLI_RELAY_URL=wss://relay.<your-domain> pnpm desktop:dev      # from v2/, dev run
```

```powershell
$env:ZLI_RELAY_URL = "wss://relay.<your-domain>"; pnpm desktop:dev
```

For an installed build, set it as a user environment variable and start ZLI again (on Windows,
`setx ZLI_RELAY_URL wss://relay.<your-domain>`; quit ZLI from the tray first, since closing its window keeps it running). The value
must be a plain `wss://` URL with no query, fragment, or credentials. With `off`, or anything else, there is no relay and
Connect from anywhere stays disabled ("The relay is turned off for this PC."). It never falls back to the public one.

The mobile app has no relay setting. It gets the relay route (URL and room) from the pairing code
the desktop shows, and again, sealed, each time it connects, so there is nothing to set for a
mobile build. To change relays, change `ZLI_RELAY_URL` and restart the desktop. Paired phones pick
up the new route the next time they connect on the same network.

The protocol code never hardcodes a relay URL.
