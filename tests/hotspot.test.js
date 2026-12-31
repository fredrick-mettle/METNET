'use strict';

// Test environment must be set before config.js loads.
process.env.PAYSTACK_SECRET_KEY = 'sk_test_unit_secret';
process.env.PAYSTACK_PUBLIC_KEY = 'pk_test_unit_public';
process.env.BASE_URL = 'http://portal.test';
process.env.ROUTER_TYPE = 'mock';
process.env.DB_PATH = ':memory:';
process.env.NODE_ENV = 'test';
process.env.ADMIN_PASSWORD = 'test-admin-pass-123';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const http = require('http');

const db = require('../db');
const paystack = require('../paystack');
const routerService = require('../routerService');
const { createApp, normalizeGhanaPhone, normalizeMac, normalizeIp } = require('../server');

let server;
let baseUrl;
const paystackCalls = { initialize: [], verify: {} };
const realFetch = global.fetch;

// Stub Paystack HTTP calls so the suite runs offline.
function stubPaystack() {
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    const reply = (status, json) => ({ ok: status < 400, status, json: async () => json });
    if (u.endsWith('/transaction/initialize')) {
      const payload = JSON.parse(opts.body);
      paystackCalls.initialize.push(payload);
      return reply(200, {
        status: true,
        message: 'Authorization URL created',
        data: {
          authorization_url: `https://checkout.paystack.com/${payload.reference}`,
          access_code: `ac_${payload.reference}`,
          reference: payload.reference,
        },
      });
    }
    if (u.includes('/transaction/verify/')) {
      const ref = decodeURIComponent(u.split('/transaction/verify/')[1]);
      const data = paystackCalls.verify[ref];
      if (!data) return reply(400, { status: false, message: 'Transaction reference not found' });
      return reply(200, { status: true, message: 'Verification successful', data });
    }
    return reply(404, { status: false, message: 'not stubbed' });
  };
}

function sign(raw) {
  return crypto.createHmac('sha512', process.env.PAYSTACK_SECRET_KEY).update(raw).digest('hex');
}

function request(method, urlPath, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body);
    const req = http.request(
      `${baseUrl}${urlPath}`,
      {
        method,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        let raw = '';
        res.on('data', (c) => { raw += c; });
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(raw); } catch (_) { json = null; }
          resolve({ status: res.statusCode, headers: res.headers, json, raw });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

before(async () => {
  db.init(':memory:');
  stubPaystack();
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.on('listening', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  global.fetch = realFetch;
  server.close();
  db.close();
});

beforeEach(() => {
  routerService.resetForTests();
  paystackCalls.initialize = [];
  paystackCalls.verify = {};
});

/* ───────────────────────── Validation ───────────────────────── */

test('normalizes Ghana mobile numbers and detects provider', () => {
  assert.deepEqual(normalizeGhanaPhone('024 123 4567'), { phone: '0241234567', provider: 'MTN' });
  assert.deepEqual(normalizeGhanaPhone('+233 20 123 4567'), { phone: '0201234567', provider: 'Telecel' });
  assert.deepEqual(normalizeGhanaPhone('233571234567'), { phone: '0571234567', provider: 'AT' });
  assert.throws(() => normalizeGhanaPhone('0231234567'), /not an MTN, Telecel or AT/);
  assert.throws(() => normalizeGhanaPhone('12345'), /valid 10-digit/);
});

test('normalizes MAC and IP and rejects junk', () => {
  assert.equal(normalizeMac('aa-bb-cc-dd-ee-ff'), 'AA:BB:CC:DD:EE:FF');
  assert.throws(() => normalizeMac('nope'), /MAC/);
  assert.equal(normalizeIp('192.168.88.10'), '192.168.88.10');
  assert.throws(() => normalizeIp('999.1.1.1'), /IP/);
});

test('voucher code format and normalization', () => {
  assert.equal(db.isValidCodeFormat('WIF-9X2K7P'), true);
  assert.equal(db.isValidCodeFormat('WIF-0OO1I1'), false); // ambiguous characters excluded
  assert.equal(db.isValidCodeFormat('wif-9x2k7p'), false); // normalizeCode must run first
  assert.equal(db.normalizeCode(' wif-9x2k7p '), 'WIF-9X2K7P');
});

/* ───────────────────────── Plans ───────────────────────── */

test('GET /api/plans returns the five GHS packages', async () => {
  const res = await request('GET', '/api/plans');
  assert.equal(res.status, 200);
  const prices = res.json.plans.map((p) => [p.id, p.priceGhs, p.durationMinutes]);
  assert.deepEqual(prices, [
    ['1h', 2, 60],
    ['3h', 5, 180],
    ['24h', 10, 1440],
    ['7d', 40, 10080],
    ['30d', 120, 43200],
  ]);
  assert.ok(res.json.plans.every((p) => p.unlimited === true));
});

/* ───────────────────────── Payment flow ───────────────────────── */

const device = { macAddress: 'aa:bb:cc:00:11:22', ipAddress: '192.168.88.50' };

test('initialize creates a pending tx and calls Paystack with mobile_money in pesewas', async () => {
  const res = await request('POST', '/api/pay/initialize', {
    body: { planId: '24h', phone: '0244123456', email: 'a@b.co', ...device, linkOrig: 'http://neverssl.com' },
  });
  assert.equal(res.status, 200, res.raw);
  assert.match(res.json.reference, /^WIFI-/);
  assert.equal(res.json.authorizationUrl.startsWith('https://checkout.paystack.com/'), true);

  const sent = paystackCalls.initialize[0];
  assert.equal(sent.amount, 1000);
  assert.equal(sent.currency, 'GHS');
  assert.deepEqual(sent.channels, ['mobile_money']);
  assert.equal(sent.callback_url, 'http://portal.test/api/pay/verify');

  const tx = db.getTransactionByReference(res.json.reference);
  assert.equal(tx.status, 'pending');
  assert.equal(tx.mac, 'AA:BB:CC:00:11:22');
});

test('initialize rejects invalid input with clear messages', async () => {
  const bad = await request('POST', '/api/pay/initialize', { body: { planId: 'nope', phone: '0244123456', ...device } });
  assert.equal(bad.status, 400);
  const noMac = await request('POST', '/api/pay/initialize', { body: { planId: '1h', phone: '0244123456', ipAddress: device.ipAddress } });
  assert.equal(noMac.status, 400);
  assert.match(noMac.json.error, /MAC/);
  const badEmail = await request('POST', '/api/pay/initialize', { body: { planId: '1h', phone: '0244123456', email: 'x', ...device } });
  assert.equal(badEmail.status, 400);
});

test('verify with a paid transaction issues a voucher and redirects to success', async () => {
  const init = await request('POST', '/api/pay/initialize', { body: { planId: '1h', phone: '0244123456', ...device } });
  const ref = init.json.reference;
  paystackCalls.verify[ref] = { status: 'success', amount: 200, currency: 'GHS', reference: ref, paid_at: new Date().toISOString() };

  const res = await request('GET', `/api/pay/verify?reference=${ref}`);
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, `/success.html?reference=${ref}`);

  const receipt = await request('GET', `/api/pay/receipt?reference=${ref}`);
  assert.equal(receipt.json.status, 'success');
  assert.match(receipt.json.voucherCode, /^WIF-[2-9A-HJ-KM-NP-Z]{6}$/);
  assert.equal(receipt.json.online, true);
  assert.equal(routerService.getMockSessions().length, 1);
  assert.equal(routerService.getMockSessions()[0].mac, 'AA:BB:CC:00:11:22');
});

test('webhook rejects a bad signature and accepts a valid one idempotently', async () => {
  const init = await request('POST', '/api/pay/initialize', { body: { planId: '3h', phone: '0244123456', ...device } });
  const ref = init.json.reference;
  paystackCalls.verify[ref] = { status: 'success', amount: 500, currency: 'GHS', reference: ref };
  const raw = JSON.stringify({ event: 'charge.success', data: { reference: ref, status: 'success', amount: 500 } });

  const forged = await request('POST', '/api/pay/webhook', { body: raw, headers: { 'x-paystack-signature': 'deadbeef' } });
  assert.equal(forged.status, 401);
  assert.equal(db.getTransactionByReference(ref).status, 'pending');

  const headers = { 'x-paystack-signature': sign(raw) };
  const first = await request('POST', '/api/pay/webhook', { body: raw, headers });
  const second = await request('POST', '/api/pay/webhook', { body: raw, headers });
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);

  const tx = db.getTransactionByReference(ref);
  assert.equal(tx.status, 'success');
  assert.ok(db.getVoucherById(tx.voucher_id).code);
  // Only one router authorization for this payment despite two deliveries.
  assert.equal(routerService.getMockSessions().filter((s) => s.reference === ref).length, 1);
});

test('browser verify after webhook does not create a second voucher', async () => {
  const init = await request('POST', '/api/pay/initialize', { body: { planId: '7d', phone: '0244123456', ...device } });
  const ref = init.json.reference;
  paystackCalls.verify[ref] = { status: 'success', amount: 4000, currency: 'GHS', reference: ref };
  const raw = JSON.stringify({ event: 'charge.success', data: { reference: ref } });
  await request('POST', '/api/pay/webhook', { body: raw, headers: { 'x-paystack-signature': sign(raw) } });
  const voucherBefore = db.getTransactionByReference(ref).voucher_id;
  await request('GET', `/api/pay/verify?reference=${ref}`);
  assert.equal(db.getTransactionByReference(ref).voucher_id, voucherBefore);
});

test('pending Paystack status keeps the transaction pending and does not authorize', async () => {
  const init = await request('POST', '/api/pay/initialize', { body: { planId: '1h', phone: '0244123456', ...device } });
  const ref = init.json.reference;
  paystackCalls.verify[ref] = { status: 'pay_offline', amount: 200, currency: 'GHS', reference: ref };
  const res = await request('GET', `/api/pay/verify?reference=${ref}`);
  assert.equal(res.status, 302);
  const receipt = await request('GET', `/api/pay/receipt?reference=${ref}`);
  assert.equal(receipt.json.status, 'pending');
  assert.equal(receipt.json.voucherCode, undefined);
});

test('amount mismatch is never fulfilled', async () => {
  const init = await request('POST', '/api/pay/initialize', { body: { planId: '1h', phone: '0244123456', ...device } });
  const ref = init.json.reference;
  paystackCalls.verify[ref] = { status: 'success', amount: 1, currency: 'GHS', reference: ref };
  await request('GET', `/api/pay/verify?reference=${ref}`);
  assert.equal(db.getTransactionByReference(ref).status, 'pending');
});

/* ───────────────────────── Voucher re-login ───────────────────────── */

async function buyAndGetVoucher(plan = '1h') {
  const init = await request('POST', '/api/pay/initialize', { body: { planId: plan, phone: '0244123456', ...device } });
  const ref = init.json.reference;
  paystackCalls.verify[ref] = { status: 'success', amount: db.getPlan(plan).price_pesewas, currency: 'GHS', reference: ref };
  await request('GET', `/api/pay/verify?reference=${ref}`);
  return db.getVoucherById(db.getTransactionByReference(ref).voucher_id);
}

test('voucher login re-authorizes a new MAC/IP for a valid voucher', async () => {
  const voucher = await buyAndGetVoucher('3h');
  const res = await request('POST', '/api/voucher/login', {
    body: { voucherCode: voucher.code.toLowerCase(), macAddress: '11:22:33:44:55:66', ipAddress: '192.168.88.77' },
  });
  assert.equal(res.status, 200, res.raw);
  assert.equal(res.json.ok, true);
  assert.equal(db.getVoucherByCode(voucher.code).last_mac, '11:22:33:44:55:66');
  const sessions = routerService.getMockSessions();
  assert.equal(sessions[sessions.length - 1].mac, '11:22:33:44:55:66');
});

test('voucher login rejects unknown and malformed codes', async () => {
  const unknown = await request('POST', '/api/voucher/login', { body: { voucherCode: 'WIF-AAAAAA', ...device } });
  assert.equal(unknown.status, 404);
  const malformed = await request('POST', '/api/voucher/login', { body: { voucherCode: 'hello', ...device } });
  assert.equal(malformed.status, 400);
});

test('expired vouchers are refused', async () => {
  const voucher = await buyAndGetVoucher('1h');
  db.expireVoucherForTests(voucher.code);
  const res = await request('POST', '/api/voucher/login', { body: { voucherCode: voucher.code, ...device } });
  assert.equal(res.status, 410);
  assert.match(res.json.error, /expired/);
  const expired = db.getVoucherByCode(voucher.code);
  assert.equal(db.isVoucherExpired(expired), true);
  assert.equal(db.remainingMinutes(expired), 0);
});

test('voucher login is rate limited to 10 attempts per window', async () => {
  let last;
  for (let i = 0; i < 11; i += 1) {
    last = await request('POST', '/api/voucher/login', {
      body: { voucherCode: 'WIF-ZZZZZZ', ...device },
      headers: { 'X-Forwarded-For': '203.0.113.9' },
    });
  }
  assert.equal(last.status, 429);
  assert.match(last.json.error, /Too many/);
});

/* ───────────────────────── Misc ───────────────────────── */

test('unknown API routes return JSON 404 and unknown pages redirect to the portal', async () => {
  const api = await request('GET', '/api/nope');
  assert.equal(api.status, 404);
  const page = await request('GET', '/generate_204?mac=AA');
  assert.equal(page.status, 302);
  assert.equal(page.headers.location, '/index.html?mac=AA');
});

test('webhook ignores non charge.success events', async () => {
  const raw = JSON.stringify({ event: 'transfer.success', data: {} });
  const res = await request('POST', '/api/pay/webhook', { body: raw, headers: { 'x-paystack-signature': sign(raw) } });
  assert.equal(res.status, 200);
  assert.equal(res.json.ignored, true);
});

test('signature helper rejects malformed signatures', () => {
  const raw = Buffer.from('{"a":1}');
  assert.equal(paystack.isValidWebhookSignature(raw, sign(raw)), true);
  assert.equal(paystack.isValidWebhookSignature(raw, 'short'), false);
  assert.equal(paystack.isValidWebhookSignature(undefined, sign(raw)), false);
});

/* ───────────────────────── Admin dashboard ───────────────────────── */
// The sign-in rate-limit test is intentionally last: it exhausts the failed-attempt budget.

let adminAuth = null;

test('admin page is public but its API requires a session', async () => {
  const page = await request('GET', '/admin/');
  assert.equal(page.status, 200);
  assert.match(page.raw, /Wi-Fi Portal Dashboard/);
  const api = await request('GET', '/admin/api/stats');
  assert.equal(api.status, 401);
});

test('admin login rejects wrong credentials and issues a token for correct ones', async () => {
  const bad = await request('POST', '/admin/api/login', { body: { username: 'admin', password: 'wrong' } });
  assert.equal(bad.status, 401);
  const good = await request('POST', '/admin/api/login', { body: { username: 'admin', password: 'test-admin-pass-123' } });
  assert.equal(good.status, 200);
  assert.match(good.json.token, /^[0-9a-f]{64}$/);
  adminAuth = `Bearer ${good.json.token}`;
});

test('admin stats load with a session token', async () => {
  await buyAndGetVoucher('1h');
  const stats = await request('GET', '/admin/api/stats', { headers: { Authorization: adminAuth } });
  assert.equal(stats.status, 200);
  assert.ok(stats.json.totals.paidCount >= 1);
  assert.ok(stats.json.totals.revenuePesewas >= 200);
  assert.ok(stats.json.vouchers.active >= 1);
  assert.equal(stats.json.byPlan.length, 5);
});

test('admin transaction list filters by status and masks phone numbers', async () => {
  const res = await request('GET', '/admin/api/transactions?filter=success', { headers: { Authorization: adminAuth } });
  assert.equal(res.status, 200);
  assert.ok(res.json.rows.length >= 1);
  assert.ok(res.json.rows.every((r) => r.status === 'success'));
  assert.ok(res.json.rows.every((r) => r.phone.includes('****') && !r.phone.includes('0244123456')));
});

test('admin can revoke a voucher, and it cannot be revoked twice', async () => {
  const voucher = await buyAndGetVoucher('1h');
  const revoke = await request('POST', `/admin/api/vouchers/${voucher.code}/revoke`, { headers: { Authorization: adminAuth } });
  assert.equal(revoke.status, 200);
  assert.equal(db.getVoucherByCode(voucher.code).status, 'revoked');

  const list = await request('GET', '/admin/api/vouchers?filter=revoked', { headers: { Authorization: adminAuth } });
  assert.ok(list.json.rows.some((r) => r.code === voucher.code && r.state === 'revoked'));

  const again = await request('POST', `/admin/api/vouchers/${voucher.code}/revoke`, { headers: { Authorization: adminAuth } });
  assert.equal(again.status, 404);

  const bad = await request('POST', '/admin/api/vouchers/not-a-code/revoke', { headers: { Authorization: adminAuth } });
  assert.equal(bad.status, 400);
});

test('logout ends the session token', async () => {
  const out = await request('POST', '/admin/api/logout', { headers: { Authorization: adminAuth } });
  assert.equal(out.status, 200);
  const after = await request('GET', '/admin/api/stats', { headers: { Authorization: adminAuth } });
  assert.equal(after.status, 401);
  const good = await request('POST', '/admin/api/login', { body: { username: 'admin', password: 'test-admin-pass-123' } });
  adminAuth = `Bearer ${good.json.token}`;
});

test('admin sign-in is rate limited after repeated failures', async () => {
  let last;
  for (let i = 0; i < 12; i += 1) {
    last = await request('POST', '/admin/api/login', { body: { username: 'admin', password: 'wrong-password' } });
    if (last.status === 429) break;
  }
  assert.equal(last.status, 429);
});
