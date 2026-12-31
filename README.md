# METNET Wi-Fi Hotspot Captive Portal

Customers connect to the Starlink-backed Wi-Fi, the router redirects them here, they pick a plan,
pay with Mobile Money (MTN MoMo, Telecel Cash, AT Money) through Paystack in GHS, and get online.
Returning customers reconnect with their voucher code.

**Stack:** HTML5 + Tailwind (CDN) + vanilla JS · Node.js + Express · SQLite (`better-sqlite3`) ·
Paystack · `node-routeros` (MikroTik) · Omada External Portal adapter · mock router mode.

## Project structure

```
server.js           Express app: plans, payments, webhook, voucher login, rate limits
routerService.js    Router adapters: mock | mikrotik (RouterOS API) | omada (External Portal)
paystack.js         Paystack API client + HMAC SHA512 webhook signature check
db.js               SQLite schema, plan seeding, idempotent payment fulfilment, vouchers
config.js           Loads and validates .env (fails fast on misconfiguration)
public/index.html   Captive portal: plans, Buy a Plan / Have a Voucher? tabs
public/success.html Payment status, voucher code, expiry, "Start Browsing"
tests/              Unit and API tests (Paystack and router are stubbed)
.env.example        All configuration variables, documented
```

## 1. Run locally (Paystack Test Mode)

```bash
npm install
cp .env.example .env     # then set PAYSTACK_* test keys and ROUTER_TYPE=mock
npm start                # or: npm run dev
npm test                 # 18 tests, no network or router needed
```

Open `http://localhost:3000/?mac=AA:BB:CC:DD:EE:FF&ip=192.168.88.50` to simulate a router redirect.
Paystack must be able to reach your machine for the webhook, so expose the port with a tunnel
(`ngrok http 3000`) and set `BASE_URL` and the Paystack webhook URL to the tunnel's HTTPS address
(`https://<tunnel>/api/pay/webhook`).

## 2. Walled Garden (MikroTik)

Unpaid users must reach the portal and the payment pages before login:

```routeros
/ip hotspot walled-garden
add dst-host=portal.yourdomain.com comment="METNET portal" action=allow
add dst-host=*.paystack.com comment="Paystack" action=allow
add dst-host=paystack.com comment="Paystack" action=allow
add dst-host=*.paystack.co comment="Paystack" action=allow
add dst-host=paystack.co comment="Paystack" action=allow
add dst-host=checkout.paystack.com comment="Paystack checkout" action=allow
add dst-host=api.paystack.co comment="Paystack API" action=allow
add dst-host=js.paystack.co comment="Paystack JS" action=allow
add dst-host=cdn.tailwindcss.com comment="Tailwind CSS CDN" action=allow
```

API user for the portal:

```routeros
/user group add name=portal-api policy=api,read,write,policy,test
/user add name=metnet-portal group=portal-api password=<strong-password>
/ip service enable api
```

Set `ROUTER_TYPE=mikrotik`, `ROUTER_HOST`, `ROUTER_USER`, `ROUTER_PASS`. Replace the hotspot
`login.html` with a redirect to the portal that passes the router variables:

```html
<meta http-equiv="refresh" content="0; url=https://portal.yourdomain.com/?mac=$(mac)&ip=$(ip)&link-login=$(link-login-only)&link-orig=$(link-orig)&ap=$(ap-mac)">
```

## 3. Omada (External Portal)

Set the portal type to **External Portal Server** with the portal URL. Create a **Hotspot Operator**
account and use it as `ROUTER_USER` / `ROUTER_PASS`. Set `ROUTER_TYPE=omada`, `ROUTER_HOST`,
`ROUTER_PORT`, `OMADA_CONTROLLER_ID`, `OMADA_SITE`. Verify the duration field and controller version
during commissioning and test with a 1-hour plan first.

## 4. Ubuntu VPS with PM2 and Nginx

```bash
sudo apt update && sudo apt install -y nginx certbot python3-certbot-nginx build-essential
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt install -y nodejs
sudo npm install -g pm2

cd /var/www && git clone https://github.com/fredrick-mettle/METNET.git metnet && cd metnet
npm ci --omit=dev && cp .env.example .env && chmod 600 .env   # set BASE_URL and LIVE keys
pm2 start server.js --name metnet-portal && pm2 save && pm2 startup systemd
```

Nginx (`/etc/nginx/sites-available/metnet-portal`):

```nginx
server {
    listen 80;
    server_name portal.yourdomain.com;
    client_max_body_size 64k;
    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_header_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

```bash
sudo ln -s /etc/nginx/sites-available/metnet-portal /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d portal.yourdomain.com --redirect
```

Set the Paystack webhook URL to `https://portal.yourdomain.com/api/pay/webhook`.
Update with `git pull && npm ci --omit=dev && pm2 restart metnet-portal`.

## Admin dashboard

Open `/admin` on the portal. It shows sales totals, sales by plan, transactions and vouchers, and lets
you revoke a voucher. Sign in with `ADMIN_USER` and `ADMIN_PASSWORD` from `.env`. The browser receives a session token that
expires after 12 hours (or on sign out). Tokens are held in memory, so restarting the server signs everyone out.

- Leave `ADMIN_PASSWORD` empty to disable the dashboard.
- Failed sign-ins are limited to 10 per IP per 15 minutes.
- Phone numbers are masked in the dashboard.
- Revoking a voucher stops it from reconnecting. A device already online stays connected until its
  time runs out.
- Serve `/admin` over HTTPS only (the Nginx setup above does this once certbot is run).

## Security notes

- `/api/voucher/login`: 10 attempts per IP per 15 minutes. `/api/pay/initialize`: 30 per IP per 10 minutes.
- Vouchers are `WIF-` plus 6 characters with no look-alikes (`0/O`, `1/I` excluded).
- Payments are fulfilled exactly once; the browser verify and the webhook converge on one voucher.
  A router failure returns 500 to Paystack so it retries.
- Amounts are checked against the stored transaction (pesewas) before fulfilment.
- Keep `.env` at mode `600`; never commit it.
