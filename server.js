'use strict';

const path = require('path');
const crypto = require('crypto');
const express = require('express');
const rateLimit = require('express-rate-limit');

const { config, validateConfig } = require('./config');
const db = require('./db');
const paystack = require('./paystack');
const routerService = require('./routerService');

const PUBLIC_DIR = path.join(__dirname, 'public');
const ADMIN_DIR = path.join(__dirname, 'admin');
const DEFAULT_START_BROWSING_URL = 'https://www.google.com';
const PHONE_PREFIX_PROVIDERS = {
  '024': 'MTN', '054': 'MTN', '055': 'MTN', '059': 'MTN', '025': 'MTN', '053': 'MTN',
  '020': 'Telecel', '050': 'Telecel',
  '026': 'AT', '027': 'AT', '056': 'AT', '057': 'AT',
};
const MAC_RE = /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/;
const IPV4_RE = /^((25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(25[0-5]|2[0-4]\d|1?\d?\d)$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const REFERENCE_RE = /^[A-Za-z0-9_.=-]{6,100}$/;

/* ───────────────────────────── Validation ───────────────────────────── */

class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
    this.status = 400;
  }
}

/** Accepts 024…, +233 24…, 233 24… and returns { phone: '0XXXXXXXXX', provider }. */
function normalizeGhanaPhone(input) {
  const digits = String(input || '').replace(/[\s\-()]/g, '');
  let local = null;
  if (/^0\d{9}$/.test(digits)) local = digits;
  else if (/^\+?233\d{9}$/.test(digits)) local = `0${digits.replace(/^\+?233/, '')}`;
  if (!local) throw new ValidationError('Enter a valid 10-digit Ghana mobile number (e.g. 0244123456).');
  const provider = PHONE_PREFIX_PROVIDERS[local.slice(0, 3)];
  if (!provider) throw new ValidationError('This number is not an MTN, Telecel or AT mobile money number.');
  return { phone: local, provider };
}

function normalizeMac(input) {
  const mac = String(input || '').trim().replace(/-/g, ':').toUpperCase();
  if (!MAC_RE.test(mac)) {
    throw new ValidationError('Device MAC address is missing or invalid. Reconnect to the Wi-Fi and try again.');
  }
  return mac;
}

function normalizeIp(input) {
  const ip = String(input || '').trim();
  if (!IPV4_RE.test(ip)) {
    throw new ValidationError('Device IP address is missing or invalid. Reconnect to the Wi-Fi and try again.');
  }
  return ip;
}

function optionalText(input, max = 64) {
  if (input === undefined || input === null) return null;
  const s = String(input).trim().slice(0, max);
  return s === '' ? null : s;
}

function optionalHttpUrl(input) {
  const s = optionalText(input, 500);
  if (!s) return null;
  try {
    const u = new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.toString() : null;
  } catch (_) {
    return null;
  }
}

function formatGhs(pesewas) {
  return `GHS ${(pesewas / 100).toFixed(2)}`;
}

function newReference() {
  return `WIFI-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
}

/* ───────────────────────────── Concurrency ───────────────────────────── */

// Serialises work per payment reference so a browser verify and a webhook arriving
// together cannot both authorize or race on the database.
const locks = new Map();
function withLock(key, fn) {
  const prev = locks.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  const tail = next.catch(() => {});
  locks.set(key, tail);
  tail.then(() => {
    if (locks.get(key) === tail) locks.delete(key);
  });
  return next;
}

/**
 * Ensures a paid voucher is live on the router. Only contacts the router when the
 * voucher has not been authorized yet. Throws on router failure so the caller can retry.
 */
async function ensureRouterAuthorized(transaction, voucher) {
  if (voucher.router_authorized_at) return false;
  const remaining = db.remainingMinutes(voucher);
  if (remaining < 1) return false;
  await routerService.authorizeClient({
    mac: transaction.mac,
    ip: transaction.ip,
    durationMinutes: remaining,
    voucherCode: voucher.code,
    reference: transaction.reference,
    ap: transaction.ap,
    ssid: transaction.ssid,
    radioId: transaction.radio_id,
  });
  db.markVoucherAuthorized(voucher.id);
  return true;
}

/**
 * Verifies with Paystack and, if paid, fulfils and authorizes. Used by the browser
 * verify route and by the webhook (which re-verifies rather than trusting the body).
 * @returns {Promise<'success'|'failed'|'pending'>}
 */
async function reconcileWithPaystack(reference) {
  return withLock(reference, async () => {
    const tx = db.getTransactionByReference(reference);
    if (!tx) return 'failed';

    if (tx.status === 'success' && tx.voucher_id) {
      await ensureRouterAuthorized(tx, db.getVoucherById(tx.voucher_id));
      return 'success';
    }

    const data = await paystack.verifyTransaction(reference);
    const paidOk = data.status === 'success'
      && Number(data.amount) === tx.amount_pesewas
      && String(data.currency).toUpperCase() === 'GHS';

    if (paidOk) {
      const result = db.fulfilPayment(reference, {
        paystackStatus: data.status,
        paidAt: data.paid_at || undefined,
      });
      if (result.created) console.log(`[pay] ${reference} paid; voucher ${result.voucher.code} issued`);
      await ensureRouterAuthorized(result.transaction, result.voucher);
      return 'success';
    }

    if (data.status === 'failed' || data.status === 'reversed') {
      db.markTransactionFailed(reference, data.status);
      return 'failed';
    }
    return 'pending';
  });
}

/* ───────────────────────────── App factory ───────────────────────────── */

/* ───────────────────────────── Admin dashboard ───────────────────────────── */

const ADMIN_FILTERS = {
  transactions: ['all', 'pending', 'success', 'failed'],
  vouchers: ['all', 'active', 'expired', 'revoked'],
};

function safeEqual(a, b) {
  // Hash both sides first so the comparison takes constant time regardless of length.
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}

/** HTTP Basic auth for the dashboard. Disabled entirely when ADMIN_PASSWORD is empty. */
const ADMIN_SESSION_MS = 12 * 60 * 60 * 1000;
const adminSessions = new Map(); // token -> expiry timestamp (ms), held in memory

function checkAdminCredentials(username, password) {
  if (!config.admin.password) return false;
  // Evaluate both checks without short-circuiting so timing does not reveal which failed.
  const userOk = safeEqual(username, config.admin.user);
  const passOk = safeEqual(password, config.admin.password);
  return userOk && passOk;
}

function issueAdminToken() {
  const now = Date.now();
  for (const [token, expiry] of adminSessions) {
    if (expiry < now) adminSessions.delete(token);
  }
  const token = crypto.randomBytes(32).toString('hex');
  adminSessions.set(token, now + ADMIN_SESSION_MS);
  return token;
}

function bearerToken(req) {
  const m = /^Bearer ([0-9a-f]{64})$/.exec(req.get('authorization') || '');
  return m ? m[1] : null;
}

/** Requires a valid session token for the dashboard API. Tokens expire after 12 hours. */
function adminAuth(req, res, next) {
  if (!config.admin.password) {
    return res.status(503).json({ error: 'Admin dashboard is disabled. Set ADMIN_PASSWORD in .env and restart.' });
  }
  const token = bearerToken(req);
  const expiry = token ? adminSessions.get(token) : undefined;
  if (expiry && expiry > Date.now()) return next();
  if (token) adminSessions.delete(token);
  return res.status(401).json({ error: 'Your session has expired. Please sign in again.' });
}

// Only failed sign-ins count, so a signed-in dashboard never gets throttled.
const adminAuthLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  skipSuccessfulRequests: true,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: 'Too many failed sign-in attempts. Try again in 15 minutes.',
});

function pageParams(query) {
  const limit = Math.min(Math.max(parseInt(query.limit, 10) || 50, 1), 100);
  const offset = Math.max(parseInt(query.offset, 10) || 0, 0);
  return { limit, offset };
}

/** Shows only the first 3 and last 3 digits so the dashboard never exposes full numbers. */
function maskPhone(phone) {
  if (!phone) return null;
  return phone.length > 6 ? `${phone.slice(0, 3)}****${phone.slice(-3)}` : '****';
}

function nz(value) {
  return value == null ? 0 : Number(value);
}

function createAdminRouter() {
  const router = express.Router();

  // The page holds no data; every /api route below requires a valid session token.
  router.get('/', (req, res) => res.sendFile(path.join(ADMIN_DIR, 'index.html')));

  router.post('/api/login', adminAuthLimiter, (req, res) => {
    if (!config.admin.password) {
      return res.status(503).json({ error: 'Admin dashboard is disabled.' });
    }
    const { username, password } = req.body || {};
    if (!checkAdminCredentials(String(username || ''), String(password || ''))) {
      return res.status(401).json({ error: 'Incorrect username or password.' });
    }
    return res.json({ token: issueAdminToken(), expiresInHours: ADMIN_SESSION_MS / 3600000 });
  });

  router.use(adminAuth);

  router.post('/api/logout', (req, res) => {
    const token = bearerToken(req);
    if (token) adminSessions.delete(token);
    res.json({ ok: true });
  });

  router.get('/api/stats', (req, res) => {
    const { totals, vouchers, byPlan } = db.getDashboardStats();
    res.json({
      totals: {
        revenuePesewas: nz(totals.revenue_pesewas),
        revenueTodayPesewas: nz(totals.revenue_today_pesewas),
        paidCount: nz(totals.paid_count),
        paidTodayCount: nz(totals.paid_today_count),
        pendingCount: nz(totals.pending_count),
        failedCount: nz(totals.failed_count),
      },
      vouchers: {
        active: nz(vouchers.active_count),
        revoked: nz(vouchers.revoked_count),
        total: nz(vouchers.total_count),
      },
      byPlan: byPlan.map((p) => ({
        id: p.id,
        name: p.name,
        sold: nz(p.sold),
        revenuePesewas: nz(p.revenue_pesewas),
      })),
    });
  });

  router.get('/api/transactions', (req, res) => {
    const filter = ADMIN_FILTERS.transactions.includes(req.query.filter) ? req.query.filter : 'all';
    const rows = db.listTransactions({ filter, ...pageParams(req.query) });
    res.json({
      rows: rows.map((r) => ({
        reference: r.reference,
        status: r.status,
        planName: r.plan_name,
        phone: maskPhone(r.phone),
        mac: r.mac,
        ip: r.ip,
        amountPesewas: r.amount_pesewas,
        paystackStatus: r.paystack_status,
        createdAt: r.created_at,
        paidAt: r.paid_at,
        voucherCode: r.voucher_code,
      })),
    });
  });

  router.get('/api/vouchers', (req, res) => {
    const filter = ADMIN_FILTERS.vouchers.includes(req.query.filter) ? req.query.filter : 'all';
    const rows = db.listVouchers({ filter, ...pageParams(req.query) });
    res.json({
      rows: rows.map((v) => ({
        code: v.code,
        state: v.state,
        planName: v.plan_name,
        durationMinutes: v.duration_minutes,
        createdAt: v.created_at,
        expiresAt: v.expires_at,
        lastMac: v.last_mac,
        lastIp: v.last_ip,
        online: Boolean(v.router_authorized_at),
        phone: maskPhone(v.phone),
        reference: v.reference,
      })),
    });
  });

  router.post('/api/vouchers/:code/revoke', (req, res) => {
    const code = db.normalizeCode(req.params.code);
    if (!db.isValidCodeFormat(code)) return res.status(400).json({ error: 'Invalid voucher code' });
    if (!db.revokeVoucher(code)) {
      return res.status(404).json({ error: 'No active voucher with that code' });
    }
    console.log(`[admin] voucher ${code} revoked`);
    return res.json({ ok: true, code });
  });

  router.use((req, res) => res.status(404).json({ error: 'Not found' }));
  return router;
}

function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // behind Nginx: rate limits use X-Forwarded-For
  app.use((req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  // Webhook needs the raw body for HMAC verification, so it is mounted before express.json().
  app.post('/api/pay/webhook', express.raw({ type: '*/*', limit: '256kb' }), async (req, res) => {
    if (!paystack.isValidWebhookSignature(req.body, req.get('x-paystack-signature'))) {
      return res.status(401).json({ error: 'Invalid signature' });
    }

    let event;
    try {
      event = JSON.parse(req.body.toString('utf8'));
    } catch (_) {
      return res.status(400).json({ error: 'Invalid JSON' });
    }

    if (event.event !== 'charge.success' || !event.data || !event.data.reference) {
      return res.status(200).json({ received: true, ignored: true });
    }

    const reference = String(event.data.reference);
    if (!REFERENCE_RE.test(reference) || !db.getTransactionByReference(reference)) {
      console.warn(`[webhook] unknown reference ignored: ${reference.slice(0, 40)}`);
      return res.status(200).json({ received: true, ignored: true });
    }

    try {
      const status = await reconcileWithPaystack(reference);
      return res.status(200).json({ received: true, status });
    } catch (err) {
      // 500 makes Paystack retry, so a router outage cannot lose a payment.
      console.error(`[webhook] ${reference} processing failed:`, err.message);
      return res.status(500).json({ error: 'Processing failed, will retry' });
    }
  });

  app.use(express.json({ limit: '16kb' }));
  app.use(express.static(PUBLIC_DIR, { index: 'index.html', extensions: ['html'] }));

  const payLimiter = rateLimit({
    windowMs: 10 * 60 * 1000,
    limit: 30,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many payment attempts. Please wait a few minutes and try again.' },
  });

  const voucherLoginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many voucher attempts. Please wait 15 minutes and try again.' },
  });

  /* ── Config & plans ── */

  app.get('/api/health', (req, res) => res.json({ ok: true, router: config.router.type }));

  app.get('/api/config', (req, res) => {
    res.json({ hotspotName: config.hotspotName, paystackPublicKey: config.paystack.publicKey });
  });

  app.get('/api/plans', (req, res) => {
    const plans = db.getActivePlans().map((p) => ({
      id: p.id,
      name: p.name,
      description: p.description,
      durationMinutes: p.duration_minutes,
      priceGhs: p.price_pesewas / 100,
      priceLabel: formatGhs(p.price_pesewas),
      unlimited: true,
    }));
    res.json({ plans });
  });

  /* ── Payments ── */

  app.post('/api/pay/initialize', payLimiter, async (req, res) => {
    try {
      const body = req.body || {};
      const plan = db.getPlan(String(body.planId || ''));
      if (!plan) throw new ValidationError('Please choose a plan.');
      const { phone, provider } = normalizeGhanaPhone(body.phone);
      const email = body.email ? String(body.email).trim().slice(0, 120) : '';
      if (email && !EMAIL_RE.test(email)) throw new ValidationError('Enter a valid email address or leave it blank.');

      const mac = normalizeMac(body.macAddress || body.mac);
      const ip = normalizeIp(body.ipAddress || body.ip);
      const reference = newReference();

      db.createPendingTransaction({
        reference,
        plan_id: plan.id,
        phone,
        email: email || null,
        mac,
        ip,
        ap: optionalText(body.ap, 32),
        ssid: optionalText(body.ssid, 64),
        radio_id: optionalText(body.radioId, 8),
        link_login: optionalHttpUrl(body.linkLogin),
        link_orig: optionalHttpUrl(body.linkOrig),
        amount_pesewas: plan.price_pesewas,
        currency: 'GHS',
      });

      let init;
      try {
        init = await paystack.initializeTransaction({
          email: email || config.defaultCustomerEmail,
          amountPesewas: plan.price_pesewas,
          reference,
          metadata: { plan_id: plan.id, mac, ip, phone, hotspot: config.hotspotName },
        });
      } catch (err) {
        db.markTransactionFailed(reference, 'initialize_error');
        console.error(`[pay] initialize failed for ${reference}:`, err.message);
        return res.status(502).json({ error: 'Payment could not be started right now. Please try again in a moment.' });
      }

      db.setTransactionInitialized(reference, {
        accessCode: init.access_code,
        authorizationUrl: init.authorization_url,
      });
      return res.json({
        reference,
        authorizationUrl: init.authorization_url,
        amount: plan.price_pesewas,
        amountLabel: formatGhs(plan.price_pesewas),
        provider,
      });
    } catch (err) {
      if (err instanceof ValidationError) return res.status(400).json({ error: err.message });
      console.error('[pay] initialize error:', err);
      return res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
  });

  /**
   * Paystack redirects the browser here after payment. Verifies with Paystack, issues
   * the voucher, authorizes the device, then sends the user to success.html.
   */
  app.get('/api/pay/verify', async (req, res) => {
    const reference = String(req.query.reference || req.query.trxref || '');
    if (!REFERENCE_RE.test(reference) || !db.getTransactionByReference(reference)) {
      return res.redirect('/index.html?payment=error&message=' + encodeURIComponent('We could not find that payment.'));
    }
    try {
      const status = await reconcileWithPaystack(reference);
      if (status === 'failed') {
        return res.redirect(`/success.html?reference=${encodeURIComponent(reference)}&state=failed`);
      }
      return res.redirect(`/success.html?reference=${encodeURIComponent(reference)}`);
    } catch (err) {
      // Paystack or router unreachable right now: the webhook completes the flow and
      // success.html keeps polling until it does.
      console.error(`[verify] ${reference}:`, err.message);
      return res.redirect(`/success.html?reference=${encodeURIComponent(reference)}`);
    }
  });

  /** Read-only receipt for success.html. Reveals the voucher only once paid. */
  app.get('/api/pay/receipt', (req, res) => {
    const reference = String(req.query.reference || '');
    if (!REFERENCE_RE.test(reference)) return res.status(400).json({ error: 'Invalid reference' });
    const tx = db.getTransactionByReference(reference);
    if (!tx) return res.status(404).json({ error: 'Payment not found' });

    const plan = db.getPlan(tx.plan_id);
    const base = {
      reference,
      status: tx.status,
      planName: plan ? plan.name : tx.plan_id,
      amountLabel: formatGhs(tx.amount_pesewas),
      startBrowsingUrl: tx.link_orig || DEFAULT_START_BROWSING_URL,
    };
    if (tx.status !== 'success' || !tx.voucher_id) return res.json(base);

    const voucher = db.getVoucherById(tx.voucher_id);
    return res.json({
      ...base,
      voucherCode: voucher.code,
      durationMinutes: voucher.duration_minutes,
      expiresAt: voucher.expires_at,
      online: Boolean(voucher.router_authorized_at),
    });
  });

  /* ── Voucher re-login ── */

  app.post('/api/voucher/login', voucherLoginLimiter, async (req, res) => {
    try {
      const body = req.body || {};
      const code = db.normalizeCode(body.voucherCode || body.code);
      if (!db.isValidCodeFormat(code)) throw new ValidationError('Enter a valid voucher code, for example WIF-9X2K7P.');
      const mac = normalizeMac(body.macAddress || body.mac);
      const ip = normalizeIp(body.ipAddress || body.ip);

      const voucher = db.getVoucherByCode(code);
      if (!voucher || voucher.status !== 'active') {
        return res.status(404).json({ error: 'Voucher not found. Check the code and try again.' });
      }
      if (db.isVoucherExpired(voucher)) {
        return res.status(410).json({ error: 'This voucher has expired. Choose a plan to get online.' });
      }

      const remaining = db.remainingMinutes(voucher);
      await routerService.authorizeClient({
        mac,
        ip,
        durationMinutes: remaining,
        voucherCode: voucher.code,
        reference: voucher.transaction_ref,
        ap: optionalText(body.ap, 32),
        ssid: optionalText(body.ssid, 64),
        radioId: optionalText(body.radioId, 8),
      });
      db.bindVoucherToDevice(voucher.id, mac, ip);
      db.markVoucherAuthorized(voucher.id);
      console.log(`[voucher] ${voucher.code} re-authorized for ${mac} (${remaining} min left)`);

      return res.json({
        ok: true,
        message: "You're online. Enjoy your browsing!",
        expiresAt: voucher.expires_at,
        remainingMinutes: remaining,
        startBrowsingUrl: optionalHttpUrl(body.linkOrig) || DEFAULT_START_BROWSING_URL,
      });
    } catch (err) {
      if (err instanceof ValidationError) return res.status(400).json({ error: err.message });
      if (err instanceof routerService.RouterError) {
        console.error('[voucher] router error:', err.message, err.cause ? err.cause.message : '');
        return res.status(502).json({ error: err.message });
      }
      console.error('[voucher] error:', err);
      return res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
  });

  /* ── Admin dashboard (authenticated) ── */

  app.use('/admin', createAdminRouter());

  /* ── Fallbacks ── */

  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

  // Captive portal detection hits arbitrary URLs; send them to the portal home, keeping the query.
  app.use((req, res) => {
    const q = req.url.includes('?') ? '?' + req.url.split('?')[1] : '';
    res.redirect(302, '/index.html' + q);
  });

  app.use((err, req, res, _next) => {
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Malformed request' });
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Request too large' });
    console.error('[server] unhandled error:', err);
    return res.status(500).json({ error: 'Internal error' });
  });

  return app;
}

/* ───────────────────────────── Startup ───────────────────────────── */

function start() {
  const problems = validateConfig();
  if (problems.length) {
    console.error('Configuration errors:\n - ' + problems.join('\n - '));
    console.error('Fix .env (see .env.example) and restart.');
    process.exit(1);
  }
  db.init(config.dbPath);
  const server = createApp().listen(config.port, '0.0.0.0', () => {
    console.log(`${config.hotspotName} portal listening on :${config.port}`);
    console.log(`Public URL: ${config.baseUrl}  |  Router: ${config.router.type}`);
    if (config.admin.password) {
      console.log(`Admin dashboard: ${config.baseUrl}/admin (user: ${config.admin.user})`);
      if (config.admin.password.length < 12) console.warn('WARNING: ADMIN_PASSWORD is shorter than 12 characters.');
    } else {
      console.log('Admin dashboard disabled (set ADMIN_PASSWORD to enable).');
    }
  });

  const shutdown = () => {
    server.close(() => {
      db.close();
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (require.main === module) start();

module.exports = { createApp, normalizeGhanaPhone, normalizeMac, normalizeIp, reconcileWithPaystack };
