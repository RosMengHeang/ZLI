# ZLI-to-ZLI Desktop Sharing & Relay QA Runbook

This guide gives repeatable steps to verify real two-desktop ZLI-to-ZLI machine sharing (for example a **Mac mini** running ZLI as the host and a **Windows** desktop running ZLI as the client), over both **LAN** and the **self-hosted blind E2E relay**.

## Automated Verification (Runs Locally in Seconds)

From `v2/`:

```bash
pnpm vitest run apps/desktop/src/machines/peer/peerSharing.test.ts packages/remote-protocol/src/peerPolicy.test.ts apps/desktop/src/machines/hostSetup.test.ts
```

This tests two real `PeerHostManager` / `PeerClientManager` / `MachineSwitcher` peers over:
1. Direct LAN WebSocket (`/peer`) with one-time invite, host approval, project-scoped `collaborate` isolation, and invite single-use rejection.
2. Explicit host rejection without saving credentials.
3. Self-hosted blind E2E `RelayServer` (`/relay`) with ciphertext verification (no plaintext project names, files, or tokens on relay frames), `read`-only enforcement, saved reconnect, live grant update, and live revocation.
4. Explicit trusted `full` control grant.
5. macOS (`Darwin arm64`/`x64`) SSH probe & host package checks.

## Optional: Build & Run the Blind E2E Relay Locally

Build the desktop bundles (includes `apps/desktop/dist/zli-relay.js`):

```bash
cd v2
pnpm run build
```

Run the standalone relay (replace `--host 0.0.0.0` if testing between two physical machines on a network):

```bash
node apps/desktop/dist/zli-relay.js --host 127.0.0.1 --port 47325
```

Check health:

```bash
curl http://127.0.0.1:47325/health
# {"ok":true,"rooms":0}
```

> **Security note:** The relay only sees room IDs, session IDs, and opaque ChaCha20-Poly1305 ciphertext. All X25519 keys, invitation secrets, credentials, project metadata, and runtime frames remain end-to-end encrypted between the two ZLI desktops.

## Real Two-Desktop Manual QA (Mac mini Host + Windows Client)

### 1. Prepare the Host (Mac mini)
1. Open ZLI on the Mac mini with at least two projects open (for example `project-shared` and `project-private`).
2. Open **Settings > Machines** and scroll to **Share this computer (ZLI-to-ZLI)**.
3. Toggle **Allow paired ZLI desktops to connect** ON.
   - Verify status shows **Sharing on**, a **Host fingerprint** (e.g. `A1B2-C3D4-...`), and a **LAN endpoint**.
4. *(For relay testing)* Enter your relay URL (e.g. `ws://<relay-ip>:47325/relay` or `wss://...`) and click **Save**.
   - Verify the badge turns **Relay connected**.
5. Click **Create invitation** and copy the one-time `zli-peer:...` code.

### 2. Join from the Client (Windows)
1. Open **Settings > Machines** (or **New agent > Options > Add machine…**) and click **Add a remote machine**.
2. Select the **ZLI desktop** tab and paste the `zli-peer:...` invitation code.
3. Verify the preview card displays:
   - Host name, **macOS** badge, matching **Key fingerprint**, and transport (**LAN** and/or **E2E Relay**).
4. Click **Request access**.
   - Verify the dialog shows **Waiting for \<host\> to approve access...**.

### 3. Explicit Host Approval & Project Scope Check
1. On the Mac mini (**Settings > Machines > Pending approval**), verify the Windows computer's name, **Windows** badge, key fingerprint, and transport (`Via LAN` or `Via Relay`).
2. Leave **Selected projects** selected, check ONLY `project-shared`, select **Read only**, and click **Approve access**.
3. On Windows:
   - Verify the Mac mini appears under **Settings > Machines** with **macOS**, **Read-only · 1 project**, and **Connected**.
   - Click **Show** (or switch from **New agent > Options**).
   - Verify ONLY `project-shared` appears (`project-private` and host terminals are completely absent).
   - Open **New agent** and verify the read-only banner appears and **Start chat** is disabled.

### 4. Collaborate Scope & Reconnect Check
1. Repeat pairing (or test with a second invite) approving **Selected projects** + **Collaborate** on `project-shared`:
   - Verify **New agent** allows starting a supervised chat agent on `project-shared`, hides terminal mode, and omits `Full access` from Permissions.
   - Disconnect the Mac mini from **Settings > Machines**, then click **Reconnect** (and test **Connect** from **New agent > Options**): confirm it reconnects without a new invitation.

### 5. Live Revocation Check
1. While Windows is connected and viewing the Mac mini, click **Revoke** next to the Windows peer on the Mac mini.
2. Verify Windows immediately disconnects and shows **Access revoked** in **Settings > Machines**, and attempting to reconnect is refused until a new invitation is created and approved.
