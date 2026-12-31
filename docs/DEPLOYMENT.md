# Deployment

The bot is a single Node.js/Express process backed by a local SQLite file. Deploy **one instance** with a **persistent disk**, expose HTTPS, and point Meta's webhook at `https://<host>/webhook`.

Important constraints that apply to every platform below:

- **One instance only.** The processing queue is in-process and SQLite is a local file. Do not enable autoscaling, multiple replicas, or zero-downtime multi-instance rolling deploys that run two servers against the same data.
- **Persistent storage is mandatory.** `DB_PATH` must live on a disk that survives restarts and redeploys. On ephemeral filesystems (Railway/Render without a volume), every restart wipes users, bookings and dedupe records.
- **Secrets belong in the platform's environment/secret settings**, never in the repository.
- **The app must be in Live mode** with the webhook subscribed for real traffic. See [`META_SETUP.md`](META_SETUP.md).
- The admin CLI (`node dist/admin.js ...`) must run against the same `DB_PATH` (on the same disk/host) as the server.

Build once locally or in the platform's build step:

```bash
npm ci
npm run build        # outputs dist/
npm start            # node dist/server.js
```

Health check path: `GET /health` → `200 {"status":"ok"}`. In `package.json`, `"engines": { "node": ">=22" }`.

---

## Option A — Railway

> Railway's `railway.json` / `railway.toml` **config-as-code is deprecated** (existing files stop being read on 1 January 2027). This repo intentionally does **not** rely on it; configure the settings below in the Railway dashboard. `.nvmrc` in the repo pins Node.js 24 LTS for the build.

1. The project is a Git repository with a GitHub remote. Make sure `.env` is not committed (`.gitignore` covers it) and the code is pushed.
2. In [Railway](https://railway.com), **New Project → Deploy from GitHub repo** and select the repository. Railway's default builder (Railpack) detects Node from `package.json` / `.nvmrc`.
3. Open the service → **Settings**:
   - **Build → Build Command:** `npm ci && npm run build`
   - **Deploy → Custom Start Command:** `npm start`
   - **Deploy → Healthcheck Path:** `/health`, **Healthcheck Timeout:** `60`
   - **Deploy → Restart Policy:** `On Failure`, max retries `10`
   - **Deploy → Replicas:** `1` (never scale above one; SQLite and the in-process queue are single-instance)
   - **Deploy → Sleep Application / Serverless:** off (the service must stay awake to receive webhooks)
   - **Deploy → Deployment Teardown** (if shown on your plan): **Overlap** `0` seconds and **Draining** `20` seconds. Overlap would let two containers touch the same SQLite volume; draining gives the app its graceful-shutdown window (the app waits up to 15 s for queued work).
4. **Add a volume** to the service (Service → Volumes / right-click → Add Volume) and mount it at **`/data`**. The app must store its database on this volume; without it, every deploy or restart wipes all bookings and dedupe records.
5. Open **Variables → Raw Editor** (or add one by one) and set:
   - `DB_PATH=/data/clinic.db`
   - `WHATSAPP_TOKEN`, `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN`
   - `AI_PROVIDER=none` — uses the built-in rule-based analyzer. **No `AI_API_KEY` is needed**; if an old `AI_API_KEY` variable is still present, you can delete it.
   - Only if you want a hosted model instead: `AI_PROVIDER=openai` (or `anthropic` / `gemini`) **plus** `AI_API_KEY`, optional `AI_MODEL`.
   - Recommended: `STAFF_ALERT_WEBHOOK_URL` (and/or `STAFF_WHATSAPP_NUMBER`) so handovers actually alert someone; optional `STAFF_ALERT_WEBHOOK_TOKEN`, template names, `LOG_LEVEL=info`.
   - Do **not** set `PORT`: Railway injects it and the app reads it. `HOST` defaults to `0.0.0.0`.
   - Do **not** commit these to the repo; enter them only in Railway.
6. **Settings → Networking → Generate Domain** (or attach a custom domain). Railway gives you HTTPS automatically. Your Meta callback URL is `https://<railway-domain>/webhook`.
7. Wait for the deploy to finish. In **Deploy Logs**, confirm the line `server_started` includes `"dbPath":"/data/clinic.db"` — that proves the app is writing to the mounted volume and not ephemeral storage — and, in no-AI mode, `"aiProvider":"none","aiModel":"local-rules"`. Then check:
   ```bash
   curl https://<railway-domain>/health
   # {"status":"ok"}
   ```
   If the log shows a different path, fix `DB_PATH` and the volume mount before continuing.
8. In the Railway dashboard open the service's **Shell** (or install the Railway CLI and use `railway ssh` after `railway login` / `railway link`), then run admin commands against the same database:
   ```bash
   node dist/admin.js list
   ```
   Run the admin CLI from the shell, not with `railway run` on your laptop: `railway run` would execute locally without access to the volume's SQLite file.
9. **Persistence check:** redeploy the service once (Deploy → Redeploy), then run `node dist/admin.js list` again or send a test message. Anything written before the redeploy must still be there. If it is not, the volume is missing or `DB_PATH` points outside `/data`.
10. Continue with [`META_SETUP.md`](META_SETUP.md) to set the webhook URL and switch to Live mode.

**Backups:** Railway volumes are not a substitute for backups. Enable volume backups if your plan provides them, and/or periodically copy `/data/clinic.db` (using SQLite's `.backup` or a consistent snapshot) off the volume to secure storage; it contains personal data. Don't copy a live database file with plain `cp` while the service is writing — use `sqlite3 /data/clinic.db ".backup '/data/backup.db'"` in the service shell and then download that file.

**Troubleshooting:**
- Build fails on `better-sqlite3`: confirm the build is using Node 24 from `.nvmrc`; Railpack provides a C++ toolchain if a prebuilt binary is unavailable. Avoid pinning an unsupported Node version.
- The service restarts repeatedly or `/health` never goes green: open Deploy Logs; a startup error lists missing variable names or the clinic config path, never secret values. `Missing required environment variables: AI_API_KEY` means `AI_PROVIDER` is not set to `none` (the default when unset is `openai`) — set `AI_PROVIDER=none` or add the key.
- `no such table` / data missing after redeploy: the volume is not mounted at `/data` or `DB_PATH` is not `/data/clinic.db`; check the `dbPath` in the `server_started` log line.
- Data disappears after a deploy: the volume is not mounted at `/data`, or `DB_PATH` is not `/data/clinic.db`.

---

## Option B — Render

1. Push the project to GitHub (no `.env`).
2. In [Render](https://render.com), **New → Web Service** → connect the repository.
3. Settings:
   - **Runtime:** Node
   - **Build command:** `npm ci && npm run build`
   - **Start command:** `npm start`
   - **Health check path:** `/health`
   - **Instance type:** one instance only (no autoscaling; avoid "zero-downtime deploys" if they would briefly run two instances against SQLite).
   - **Node version:** uses `.nvmrc` (Node 24 LTS); minimum supported is Node 22.
4. **Environment → Add Disk** (paid feature on most plans): mount path `/data`, size as needed. Set `DB_PATH=/data/clinic.db`. Without a disk, Render's filesystem is ephemeral and data is lost on every deploy/restart.
5. Add environment variables/secrets (same list as Railway, including `AI_PROVIDER=none` for no-AI mode — no `AI_API_KEY` needed; set `AI_PROVIDER` + `AI_API_KEY` only for a hosted model). `PORT` is injected by Render; the app reads it. `HOST` defaults to `0.0.0.0`.
6. Deploy. Render provides `https://<service>.onrender.com` with TLS. Callback URL: `https://<service>.onrender.com/webhook`.
7. Verify `/health` and the deploy logs. Use Render's **Shell** to run `node dist/admin.js list` (it runs inside the same service and sees the disk).

**Note on free/starter tiers:** Render free web services spin down after inactivity and have ephemeral disks. A WhatsApp webhook waking a sleeping service can time out or miss the 200 acknowledgment window, and data will not persist. Use a paid always-on instance with a disk for real use.

---

## Option C — VPS (Ubuntu 24.04, systemd + Caddy)

This is the most predictable option: one host, a local SQLite file, Caddy for automatic HTTPS, systemd for supervision.

Assumptions: a domain such as `clinic-bot.example.com` with an A/AAAA record pointing at the VPS, SSH access, and a non-root user `clinic`. Commands run as root unless noted.

### 1. Install Node.js 22+, Caddy, and build tools

```bash
apt update
apt install -y curl ca-certificates gnupg build-essential python3 rsync

# NodeSource Node.js 22 LTS
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt install -y nodejs
node -v    # v22.x or newer

# Caddy
apt install -y debian-keyring debian-archive-keyring apt-transport-https
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | tee /etc/apt/sources.list.d/caddy-stable.list
apt update && apt install -y caddy
```

(If `better-sqlite3` fails to find a prebuilt binary for your platform, `build-essential` and `python3` let it compile from source.)

### 2. Create a service user and directories

```bash
useradd --system --create-home --home-dir /opt/clinic-bot --shell /usr/sbin/nologin clinic
mkdir -p /opt/clinic-bot/app /opt/clinic-bot/data
chown -R clinic:clinic /opt/clinic-bot
```

### 3. Deploy the application

From your workstation (or git clone on the server):

```bash
# On your machine, from the project folder:
rsync -av --exclude node_modules --exclude .env --exclude data --exclude dist \
  ./clinic-receptionist-bot/ clinic@<VPS_IP>:/opt/clinic-bot/app/
```

Then on the VPS:

```bash
cd /opt/clinic-bot/app
sudo -u clinic npm ci
sudo -u clinic npm run build
sudo -u clinic npm ci --omit=dev   # optional: trim dev dependencies after build
```

(Alternatively `git clone` the repository into `/opt/clinic-bot/app` and run the same commands, then `git pull` for updates.) You can then optionally remove `tests/` from the deployed copy if you like; it is not used at runtime.

### 4. Configure environment

```bash
sudo -u clinic cp /opt/clinic-bot/app/.env.example /opt/clinic-bot/app/.env
sudo -u clinic chmod 600 /opt/clinic-bot/app/.env
sudo -u clinic nano /opt/clinic-bot/app/.env
```

Fill the required secrets and set:

```dotenv
NODE_ENV=production
PORT=3000
HOST=127.0.0.1          # only Caddy talks to the app
DB_PATH=/opt/clinic-bot/data/clinic.db
LOG_LEVEL=info
AI_PROVIDER=none        # built-in analyzer; omit AI_API_KEY. Use openai/anthropic/gemini + AI_API_KEY for a hosted model.
```

Also set `STAFF_ALERT_WEBHOOK_URL` and/or `STAFF_WHATSAPP_NUMBER`, and the template names if you renamed them.

### 5. Run as a systemd service

Create `/etc/systemd/system/clinic-bot.service`:

```ini
[Unit]
Description=Clinic WhatsApp receptionist bot
After=network.target

[Service]
Type=simple
User=clinic
Group=clinic
WorkingDirectory=/opt/clinic-bot/app
ExecStart=/usr/bin/node dist/server.js
Restart=always
RestartSec=3
Environment=NODE_ENV=production
# Load secrets from the protected env file
EnvironmentFile=/opt/clinic-bot/app/.env
# Hardening
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
ProtectHome=true
ReadWritePaths=/opt/clinic-bot/data

[Install]
WantedBy=multi-user.target
```

```bash
systemctl daemon-reload
systemctl enable --now clinic-bot
systemctl status clinic-bot --no-pager
journalctl -u clinic-bot -f      # logs (no message contents or full phone numbers)
```

The process shuts down gracefully on `SIGTERM`/`SIGINT`: it stops accepting webhooks, drains queued work briefly, and closes the database.

### 6. Put Caddy in front (automatic HTTPS)

Create `/etc/caddy/Caddyfile`:

```caddyfile
clinic-bot.example.com {
    encode zstd gzip
    reverse_proxy 127.0.0.1:3000
}
```

```bash
systemctl reload caddy
curl -I https://clinic-bot.example.com/health
```

Caddy obtains and renews Let's Encrypt certificates automatically. Make sure the VPS firewall/security group allows inbound TCP 80 and 443 (and your SSH port); the app port 3000 stays local-only.

### 7. Meta webhook

Set the callback URL to `https://clinic-bot.example.com/webhook` with your verify token and subscribe to the `messages` webhook field, as in [`META_SETUP.md`](META_SETUP.md).

### 8. Updating the app

```bash
# From your machine
rsync -av --delete --exclude node_modules --exclude .env --exclude data --exclude dist \
  ./clinic-receptionist-bot/ clinic@<VPS_IP>:/opt/clinic-bot/app/
```

```bash
# On the VPS
cd /opt/clinic-bot/app
sudo -u clinic npm ci && sudo -u clinic npm run build
sudo systemctl restart clinic-bot
journalctl -u clinic-bot -n 50 --no-pager
```

SQLite applies schema migrations automatically at startup (`openDatabase`). Back up first (next section).

### 9. Backups

`sqlite3` CLI is handy (`apt install -y sqlite3`). Online backups are safe with SQLite's backup command while the bot is running:

```bash
mkdir -p /var/backups/clinic-bot
sqlite3 /opt/clinic-bot/data/clinic.db ".backup '/var/backups/clinic-bot/clinic-$(date +%F-%H%M).db'"
```

Add a root cron job (`crontab -e`):

```cron
17 3 * * * sqlite3 /opt/clinic-bot/data/clinic.db ".backup '/var/backups/clinic-bot/clinic-$(date +\%F-\%H\%M).db'" && find /var/backups/clinic-bot -name 'clinic-*.db' -mtime +14 -delete
```

The database contains personal data (names, phone numbers, appointment details, message IDs). Restrict permissions (`chmod 700 /var/backups/clinic-bot`), keep retention short, and delete backups when fulfilling a deletion request if your policy promises that. The WAL/SHM files (`clinic.db-wal`, `clinic.db-shm`) are normal while SQLite runs; `.backup` produces a consistent single file.

### 10. Admin CLI on the VPS

```bash
cd /opt/clinic-bot/app
sudo -u clinic DB_PATH=/opt/clinic-bot/data/clinic.db node dist/admin.js list
sudo -u clinic DB_PATH=/opt/clinic-bot/data/clinic.db node dist/admin.js resume --user 7
sudo -u clinic DB_PATH=/opt/clinic-bot/data/clinic.db node dist/admin.js delete --user 7 --confirm
```

(If `.env` is in the working directory, `DB_PATH` is loaded from it automatically; passing it explicitly is harmless.)

### 11. Hardening notes

- Only Caddy exposes ports 80/443; keep `HOST=127.0.0.1` and do not open port 3000 in the firewall.
- `/opt/clinic-bot/app/.env` should be `600` owned by `clinic`.
- The `clinic` user owns only the app and data directories; systemd already restricts writes to the data directory.
- Rotate `WHATSAPP_TOKEN` before expiry and update `.env`, then `systemctl restart clinic-bot`. Rotate `WHATSAPP_VERIFY_TOKEN`/`WHATSAPP_APP_SECRET` only in lockstep with the App Dashboard.
- Enable `unattended-upgrades` for OS security patches.

---

## Post-deploy checklist (any platform)

- [ ] `GET https://<host>/health` returns `{"status":"ok"}`.
- [ ] Logs show `server_started` once and no `staff_notification_unconfigured_at_startup` warning (or you accept the warning knowingly).
- [ ] `.env` is not in the repo (`git status` clean of secrets) and secrets are set in the platform's environment settings.
- [ ] `AI_PROVIDER` is set explicitly (`none` for no-AI mode, with no `AI_API_KEY`; or a hosted provider with `AI_API_KEY`).
- [ ] Persistent disk/volume mounted at `/data` and `DB_PATH=/data/clinic.db`; `server_started` logs that `dbPath`; after a redeploy, existing conversations/bookings are still visible in `admin list`.
- [ ] Exactly one instance/replica is running.
- [ ] Meta callback URL is `https://<host>/webhook`; verification succeeds; the `messages` field is subscribed and the app is subscribed to the WABA.
- [ ] App is in Live mode for real customer traffic.
- [ ] Templates `staff_handover` and `clinic_update` are approved (or your chosen names are configured).
- [ ] Staff alert webhook or staff WhatsApp number set and tested via a handover in the phone script.
- [ ] Admin CLI works from the deployed host and can list, resume and delete.
- [ ] `DATA_RETENTION_DAYS` is right for the clinic (default 30). The first start permanently deletes chat data already older than that; appointments are kept.
- [ ] Backups scheduled and retention understood. Backups are not covered by the automatic purge, so expire them separately.
- [ ] Run [`MANUAL_TEST_SCRIPT.md`](MANUAL_TEST_SCRIPT.md) against the deployed URL.

---

## Scaling caveat

If you outgrow one instance you must move from SQLite to a server database (for example PostgreSQL with a unique partial index on active appointments) and from the in-process queue to a durable queue with a single consumer or idempotent workers. The current design deliberately stays single-instance to guarantee no double-booking with simple operations.
