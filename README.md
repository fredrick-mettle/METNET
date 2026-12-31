# METNET Wi-Fi Hotspot Captive Portal

A captive portal for a Starlink-based community Wi-Fi service. Customers connect to the hotspot, choose a plan, pay with Mobile Money (MTN, Telecel, AT) in GHS through Paystack, and are authorized on the router. Customers who already hold a voucher can reconnect after a disconnect or a change of device.

## Architecture

```
 Customer phone ──► Captive portal (Node/Express)  ──► Paystack (Mobile Money)
                     │  web app: public/, /api/*         ▲ webhook + verify
                     │  hosted on Vercel                 │
                     ▼                                   │
             Supabase Postgres  ◄── router_jobs queue ──┘
                     ▲
                     │  polls the queue (outbound HTTPS/Postgres only)
             Relay (relay.js) on the router LAN ──► MikroTik RouterOS API
                                                 └► Omada controller (External Portal)
```

- **Web app** (`server.js`, `public/`, `admin/`): serves the portal, takes payments, issues vouchers, and queues router logins. It never calls the router directly, so it can run on Vercel.
- **Database** (`db.js`, `db/schema.sql`): PostgreSQL. Supabase in production, or a local PGlite server for development. Row-level security is on for every table, so the public Supabase API keys cannot read data.
- **Relay** (`relay.js`, `relayWorker.js`, `routerService.js`): runs on a machine that can reach the router and applies each queued login through the MikroTik or Omada adapter. Several relays can run at once, because jobs are claimed with `FOR UPDATE SKIP LOCKED`.
- **Mock router** (`ROUTER_TYPE=mock`): logs authorizations and keeps them in memory, so you can test the whole flow with no router.

## Folder structure

```
.
├── admin/index.html        Admin dashboard (sign-in form, stats, transactions, vouchers, revoke)
├── api/index.js            Vercel serverless entry point (wraps the Express app)
├── config.js               Loads and validates .env
├── db.js                   All SQL (Postgres): plans, payments, vouchers, router queue, admin, rate limits
├── db/
│   ├── pool.js             Creates the pg connection pool
│   ├── schema.sql          Tables, RLS, seed plans (idempotent)
│   └── migrate.js          npm run db:migrate
├── paystack.js             Paystack API client and webhook signature check
├── public/
│   ├── index.html          Captive portal (buy a plan / voucher login)
│   └── success.html        Payment status and voucher display
├── relay.js                On-site router worker entry point
├── relayWorker.js          Claims and applies queued router logins, with retries
├── routerService.js        MikroTik, Omada and mock adapters
├── scripts/local-postgres.js  Local Postgres for development
├── server.js               Express app: API, webhook, admin routes, startup
├── tests/hotspot.test.js   Test suite (node:test, runs against in-process Postgres)
├── vercel.json             Routes all requests to api/index.js
├── .env.example            Every setting, with comments
└── package.json
```

## Requirements

- Node.js 18.17 or newer (20 LTS recommended)
- A Paystack account (test keys for development)
- A Supabase project (production) or the local database script (development)
- For real routers: MikroTik RouterOS API enabled, or an Omada controller with the External Portal and a Hotspot Operator account

## Configuration

Copy `.env.example` to `.env` and fill it in. The important settings:

| Variable | Purpose |
| --- | --- |
| `PORT` | Port the web app listens on (default 3000) |
| `BASE_URL` | Public URL of the portal. Paystack returns customers here. |
| `PAYSTACK_SECRET_KEY` / `PAYSTACK_PUBLIC_KEY` | Paystack keys. Test keys start with `sk_test_` / `pk_test_`. |
| `DATABASE_URL` | Postgres connection string (Supabase transaction pooler, or local) |
| `DATABASE_SSL` | `true` for Supabase, `false` for the local database |
| `ROUTER_TYPE` | `mock`, `mikrotik` or `omada` |
| `ROUTER_HOST` / `ROUTER_USER` / `ROUTER_PASS` | Router address and API or operator login |
| `RELAY_IN_PROCESS` | `true` runs the router worker inside the web app (local); `false` when `relay.js` runs elsewhere (Vercel) |
| `ADMIN_USER` / `ADMIN_PASSWORD` | Admin dashboard sign-in. Leave the password empty to disable the dashboard. |
| `HOTSPOT_NAME` | Brand shown on the portal |

Run `npm run dev` or `npm start` and the app reports any configuration problem at startup.

## Vouchers

Codes look like `WIF-9X2K7P`: the prefix `WIF-` followed by six characters. The characters are drawn from `23456789ABCDEFGHJKMNPQRSTUVWXYZ`, so 0, O, 1, I and L never appear. A code is issued once per paid transaction and is valid for the plan duration. Customers re-enter the code on the portal to reconnect. Each login is checked against the remaining time and rate limited to 10 attempts per 15 minutes per IP.

## Plans

| Plan | Price (GHS) | Access |
| --- | --- | --- |
| 1 Hour | 2 | Unlimited speed for 1 hour |
| 3 Hours | 5 | 3 hours |
| 24 Hours | 10 | 24 hours |
| 7 Days | 40 | 7 days |
| 30 Days | 120 | 30 days |

Plans live in the `plans` table, so you can change prices in SQL without a deploy.

## Local development (Paystack Test Mode)

1. **Install dependencies** (no native modules, so a plain install works):

   ```bash
   npm install
   cp .env.example .env
   ```

2. **Start a local database** in its own terminal (leave it running):

   ```bash
   npm run db:local
   ```

   Then set these in `.env`:

   ```
   DATABASE_URL=postgres://postgres@127.0.0.1:5432/postgres
   DATABASE_SSL=false
   RELAY_IN_PROCESS=true
   ```

   To use Supabase instead, set `DATABASE_URL` to the Transaction pooler string from Supabase → Connect, set `DATABASE_SSL=true`, and run `npm run db:migrate` once.

3. **Set Paystack test keys.** In the Paystack dashboard, switch to **Test Mode** and copy the keys from Settings → API Keys & Webhooks into `PAYSTACK_SECRET_KEY` and `PAYSTACK_PUBLIC_KEY`.

4. **Expose the portal to Paystack.** Paystack must reach your webhook and redirect back to `BASE_URL`. Use a tunnel such as ngrok or Cloudflare Tunnel:

   ```bash
   ngrok http 3000
   ```

   Set `BASE_URL=https://<your-tunnel>.ngrok-free.app`, then restart the app.

5. **Register the webhook.** In Paystack → Settings → API Keys & Webhooks, set the webhook URL to `${BASE_URL}/api/pay/webhook`.

6. **Run the app:**

   ```bash
   npm run dev
   ```

   Open `http://localhost:3000` (or your tunnel URL). In Test Mode, Mobile Money charges are approved from the test flow in the Paystack checkout. No real money moves.

7. **Run the tests:** `npm test`. They use an in-process Postgres and a mocked Paystack, so they need no network.

**Mock router:** with `ROUTER_TYPE=mock` the portal works end to end without a router. Authorizations are logged, and `routerService.getMockSessions()` lists them.

**Admin dashboard:** open `${BASE_URL}/admin`, sign in with `ADMIN_USER` and `ADMIN_PASSWORD`, and use the tabs to view stats, transactions and vouchers, or to revoke a voucher. Sessions last 12 hours and are stored in the database as hashes.

## Walled Garden

Customers must reach the payment pages and the portal before they pay, so add these domains to the router's walled garden (MikroTik `/ip hotspot walled-garden`, or the Omada portal's free-access list):

| Domain | Why |
| --- | --- |
| `*.paystack.com` | Paystack checkout and assets |
| `*.paystack.co` | Paystack API and checkout (`api.paystack.co`) |
| `checkout.paystack.com` | Mobile Money checkout page |
| `cdn.tailwindcss.com` | Tailwind CSS for the portal |
| `www.google.com` | Default "Start Browsing" destination |
| Your portal domain (for example `portal.example.com`) | The portal itself |

MikroTik example:

```
/ip hotspot walled-garden add dst-host=*.paystack.com comment="Paystack"
/ip hotspot walled-garden add dst-host=*.paystack.co comment="Paystack"
/ip hotspot walled-garden add dst-host=checkout.paystack.com comment="Paystack checkout"
/ip hotspot walled-garden add dst-host=cdn.tailwindcss.com comment="Tailwind"
/ip hotspot walled-garden add dst-host=portal.example.com comment="Portal"
```

## Router setup

### MikroTik (RouterOS 6.49+ or 7.x)

1. Enable the API service: `/ip service enable api` (or `api-ssl` with `ROUTER_TLS=true`, port 8729).
2. Create a dedicated user with the `api,read,write,policy` groups for the relay: `/user add name=metnet group=full password=...`
3. Set `ROUTER_TYPE=mikrotik`, `ROUTER_HOST`, `ROUTER_USER` and `ROUTER_PASS`. Optionally set `ROUTER_MIKROTIK_PROFILE` to a hotspot user profile.
4. Point the hotspot login page at the portal, or use the redirect parameters. The portal reads `mac`, `ip`, `link-login`, `link-orig`, `ap`, `ssid`, and `radio-id` (MikroTik `$(mac)`, `$(ip)`, `$(link-login-only)`, `$(link-orig)`) automatically.

### Omada (v5.0.15+ / v6.x)

1. Create a Hotspot Operator account in the controller, and set `ROUTER_USER` and `ROUTER_PASS` to its credentials.
2. Enable the External Portal and set its URL to `${BASE_URL}/`.
3. Set `ROUTER_TYPE=omada`, `OMADA_CONTROLLER_ID` (from the controller URL), `OMADA_SITE`, and the optional AP and SSID values. Keep `OMADA_INSECURE_TLS=true` for self-signed controller certificates.
4. Omada `extPortal/auth` cannot validate Omada-native vouchers, so the portal validates vouchers itself and authorizes with `authType: 4`.

## Production: Vercel + Supabase, with the relay on the router network

Vercel runs the web app, and Supabase stores the data. The router is on a private network that Vercel cannot reach, so a relay runs on a machine next to the router.

### 1. Supabase

1. Create a project (region close to Ghana, for example `eu-west-1`).
2. Apply the schema. Either run `npm run db:migrate` with `DATABASE_URL` set to the direct connection string, or paste `db/schema.sql` into the Supabase SQL editor. The script is idempotent.
3. Copy the **Transaction pooler** connection string (port 6543) from Connect. This is the `DATABASE_URL` for Vercel and the relay.
4. Keep the Data API and RLS settings as they are. The app reads and writes through `DATABASE_URL`, so no Supabase API keys are needed.

### 2. Vercel

1. Import the GitHub repository in Vercel. No build command is needed. `vercel.json` routes every request to `api/index.js`, and `public/` is served as static files.
2. Add these environment variables (Production): `BASE_URL`, `HOTSPOT_NAME`, `DATABASE_URL`, `DATABASE_SSL=true`, `DATABASE_POOL_MAX=2`, `RELAY_IN_PROCESS=false`, `PAYSTACK_SECRET_KEY`, `PAYSTACK_PUBLIC_KEY`, `ADMIN_USER`, `ADMIN_PASSWORD`, `ROUTER_TYPE`.
3. Attach your domain (for example `portal.example.com`) and set `BASE_URL` to it.
4. Set the Paystack webhook to `https://portal.example.com/api/pay/webhook`.

### 3. Relay on the router network

Run this on a small always-on machine on the hotspot LAN, such as a Raspberry Pi or an Ubuntu box. It needs outbound access to Supabase and a route to the router. It does not need inbound ports.

```bash
git clone <repo> metnet && cd metnet
npm ci --omit=dev
cp .env.example .env   # set DATABASE_URL (Supabase pooler), RELAY_IN_PROCESS=false, ROUTER_* values
npm run relay
```

Keep it running with PM2 (see below), or with `npm run relay` under a systemd service. The relay logs each job it applies and retries failed jobs with a 15-second backoff, up to 5 attempts.

> Only one relay is needed, but several are safe. Each queued login is claimed by exactly one relay.

## Ubuntu VPS with PM2 and Nginx

Use this when the router is reachable from the VPS (for example over a VPN or a public API port), or to host the portal on your own server. Both options need the same `.env`.

### 1. Server setup

```bash
sudo apt update && sudo apt install -y nginx certbot python3-certbot-nginx build-essential
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt install -y nodejs
sudo npm install -g pm2

sudo adduser --system --group --home /opt/metnet metnet
sudo git clone <repo> /opt/metnet/app
cd /opt/metnet/app
sudo -u metnet npm ci --omit=dev
sudo -u metnet cp .env.example .env
sudo -u metnet nano .env       # fill in DATABASE_URL, Paystack, ROUTER_*, BASE_URL=https://portal.example.com
```

### 2. Run with PM2

Create `ecosystem.config.js` in `/opt/metnet/app`:

```js
module.exports = {
  apps: [
    {
      name: 'metnet-portal',
      script: 'server.js',
      cwd: '/opt/metnet/app',
      instances: 1,
      env: { NODE_ENV: 'production', RELAY_IN_PROCESS: 'false' },
      max_memory_restart: '300M',
    },
    {
      name: 'metnet-relay',
      script: 'relay.js',
      cwd: '/opt/metnet/app',
      env: { NODE_ENV: 'production' },
      max_memory_restart: '200M',
    },
  ],
};
```

Both processes read `.env`. `RELAY_IN_PROCESS=false` makes the web process only queue logins, and `metnet-relay` applies them. Do not run the relay on a server that cannot reach the router. Its queued logins would stay pending until a relay can reach it.

```bash
sudo -u metnet pm2 start ecosystem.config.js
sudo -u metnet pm2 save
sudo env PATH=$PATH:/usr/bin pm2 startup systemd -u metnet --hp /opt/metnet
pm2 logs metnet-portal
```

### 3. Nginx reverse proxy and HTTPS

```nginx
server {
    listen 80;
    server_name portal.example.com;

    client_max_body_size 64k;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 60s;
    }
}
```

Save it as `/etc/nginx/sites-available/metnet`, enable it, and issue a certificate:

```bash
sudo ln -s /etc/nginx/sites-available/metnet /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d portal.example.com
```

Paystack requires HTTPS for the webhook and the redirect URL. Set `BASE_URL=https://portal.example.com` and restart with `pm2 restart metnet-portal`.

## Security notes

- Never commit `.env`. It is excluded by `.gitignore`.
- The webhook checks `x-paystack-signature` (HMAC SHA512 of the raw body) with a constant-time comparison. Payments are re-verified with Paystack before any voucher is issued, and the amount and currency are checked against the transaction.
- Payments are idempotent. A repeated webhook, or a browser verify that arrives after the webhook, never creates a second voucher.
- Rate limits are stored in the database, so they hold across serverless instances. Payment starts are limited to 30 per 10 minutes per IP, voucher logins to 10 per 15 minutes, and failed admin sign-ins to 10 per 15 minutes.
- Admin sessions use random tokens. Only their SHA-256 hashes are stored, and they expire after 12 hours.
- Phone numbers are masked in the admin dashboard.
- Revoking a voucher stops it from logging in again. It does not disconnect a device that is already online until its time runs out.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| "DATABASE_URL is missing" at startup | Set `DATABASE_URL` in `.env`. |
| Vouchers never reach the router | Check the relay logs. Confirm `RELAY_IN_PROCESS` is true locally or the relay is running in production. |
| Customer sees "Connecting you now" | The relay has not picked up the login yet. Check that `npm run relay` is running and can reach the router. |
| Webhook returns 401 | `PAYSTACK_SECRET_KEY` does not match the key that Paystack used. |
| Admin sign-in fails | Check `ADMIN_PASSWORD` is set and restart. After 10 failed attempts, wait 15 minutes. |
| Paystack page does not load on the hotspot | Add the walled-garden domains above. |
