# Deploying the control plane — Railway + Neon

The control plane runs on **Railway** (the app) with its data in **Neon** (Postgres).
Both free plans need no card. They are separate on purpose: the data stays put if the
app ever moves host.

| | Free plan | What to know |
| --- | --- | --- |
| Railway | $5 of usage a month | The service **sleeps** after 5–10 idle minutes and wakes on the next request. While it boots, its proxy answers `502`; the desktop app and the website retry through that (`src/utils/wakingFetch.js`). |
| Neon | 1 GB, 100 compute-hours a month per project | Compute suspends after 5 idle minutes and wakes on the next query. Data is never deleted for inactivity. At a limit it suspends until next month. |

Railway no longer accepts `railway.toml` for new services, so the service is set up
once in the dashboard as below. There is no deploy workflow in this repository:
Railway deploys `main` itself, after CI passes.

## 1. Neon — the database

1. Sign up at [neon.com](https://neon.com) and create a project. Pick the region
   closest to the Railway region you will use (for India, Singapore).
2. **Connection string** → copy the **pooled** URL. It looks like
   `postgresql://user:password@ep-…-pooler.<region>.aws.neon.tech/neondb?sslmode=require`.

The service creates its own tables on first start (`plans`, `tenants`, `users`,
`devices`, `enquiries`); no migration step.

## 2. Railway — the app

1. Sign up at [railway.com](https://railway.com) with GitHub. **New project → Deploy
   from GitHub repo →** `vinodkumarsharma276/tally-backup`.
2. Service **Settings**:
   - **Root Directory**: `/server` (Railway then finds `server/Dockerfile`).
   - **Watch Paths**: `/server/**`, so desktop or site changes do not redeploy it.
   - **Branch**: `main`, with **Wait for CI** on.
   - **Healthcheck Path**: `/health`.
   - **Serverless**: on (the free plan sleeps services in any case).
3. **Variables** (use the RAW editor; seal the secrets from each variable's ⋯ menu):

   ```
   NODE_ENV=production
   STORE=postgres
   DATABASE_URL=<Neon pooled connection string>
   CONTACT_STORE=postgres
   AUDIT_SINK=console
   GOOGLE_CLIENT_IDS=<desktop OAuth client id>
   JWT_SECRET=<long random string>             # seal
   VENDING_MASTER_SECRET=<long random string>  # seal
   BILLING_WEBHOOK_SECRET=<long random string> # seal
   SEED_TENANTS=<JSON, as before>              # seal
   CONTACT_ALLOWED_ORIGINS=https://vinodkumarsharma276.github.io
   CONTACT_INBOX=<where enquiries go>
   MAILER_PROVIDER=resend
   MAILER_FROM=Backup Genie <reports@your-verified-domain>
   MAILER_API_KEY=<Resend API key>             # seal
   ```

   **Railway blocks outbound SMTP below the Pro plan** (Free, Trial and Hobby), so
   `MAILER_PROVIDER=smtp` cannot work there: the connection is silently dropped and
   each send fails after `MAILER_SMTP_TIMEOUT_MS` (10 s). Use an HTTPS provider.
   Resend's free plan sends 3,000 emails a month (100 a day) from a domain you
   verify with DNS records; `MAILER_FROM` must use that domain.

   Railway sets `PORT` itself; do not add it. The secrets can be generated with
   `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`.
   `GOOGLE_CLIENT_IDS` must be set: in production the service refuses sign-in without it.
4. **Settings → Networking → Generate Domain.** Note the
   `https://<name>.up.railway.app` address.
5. Deploy, then check: `curl https://<name>.up.railway.app/health` →
   `{"ok":true,...}`. The deploy log's first line should say `store=postgres` and
   `enquiries=postgres`.

## 3. Point everything at the new address

The live service is `https://tally-backup-production.up.railway.app` (Railway
region Southeast Asia, Neon project `backup-genie-control-plane` in Singapore).

- `desktop/default-config.json` → `email.relay.controlPlaneUrl`, and
  `DEFAULT_CONTROL_PLANE_URL` in `ui/src/App.jsx`. Ships with the next release.
- Repository variable `CONTACT_API_URL` → `https://<name>.up.railway.app/v1/contact`,
  then re-run the **Site** workflow.
- Your own machine: `account.controlPlaneUrl` in
  `Documents\BackupGenie\config\config.json` (it points at `127.0.0.1:8787` while the
  local stand-in is in use).

## 4. Check it end to end

1. Sign in from the desktop app. The first attempt after an idle spell takes a few
   seconds longer while the service wakes; `desktop-scheduler.log` shows
   `Sign-in: service not ready … retry n` lines if it did.
2. **Settings → Email reports → Send test email** with "Our servers" selected.
3. Send the website contact form, then confirm the row in Neon:
   `SELECT data FROM enquiries ORDER BY received_at DESC LIMIT 1;`

## Moving to paid later

Both upgrade in place. Railway **Hobby** keeps the service awake (turn Serverless off);
Neon's paid plan lifts the compute and storage caps. Nothing in this repository changes.
