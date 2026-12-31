'use strict';

// Runs the full app against an in-process Postgres (PGlite) with Paystack mocked.
process.env.NODE_ENV = 'test';
process.env.ROUTER_TYPE = 'mock';
process.env.PAYSTACK_SECRET_KEY = 'sk_test_unit_secret';
process.env.PAYSTACK_PUBLIC_KEY = 'pk_test_unit_public';
process.env.BASE_URL = 'http://localhost:3000';
process.env.DATABASE_URL = 'postgres://test';
process.env.ADMIN_USER = 'admin';
process.env.ADMIN_PASSWORD = 'unit-test-admin-pass';
process.env.ROUTER_WAIT_MS = '300';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { PGlite } = require('@electric-sql/pglite');

const db = require('../db');
const { createApp, normalizeGhanaPhone, normalizeMac, normalizeIp } = require('../server');
const { processBatch, startWorker } = require('../relayWorker');
const routerService = require('../routerService');
const { config } = require('../config');

let pg;
let server;
let base;
const realFetch = global.fetch;
let lastInitAmount = 0;
const paystackState = { verifyStatus: 'success', amountOverride: null };

function installPaystackMock() {
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('/transaction/initialize')) {
      const body = JSON.parse(opts.body);
      lastInitAmount = body.amount;
      return jsonResponse({
        status: true,
        data: { authorization_url: `https://checkout.paystack.com/${body.reference}`, access_code: 'AC_' + body.reference, reference: body.reference },
      });
    }
    if (u.includes('/transaction/verify/')) {
      const reference = decodeURIComponent(u.split('/transaction/verify/')[1]);
      return jsonResponse({
        status: true,
        data: {
          reference,
          status: paystackState.verifyStatus,
          amount: paystackState.amountOverride ?? lastInitAmount,
          currency: 'GHS',
          paid_at: new Date().toISOString(),
        },
      });
    }
    return realFetch(url, opts);
  };
}

function jsonResponse(obj, status = 200) {
  return { ok: status < 400, status, json: async () => obj };
}

const api = (p, opts = {}) => fetch(base + p, {
  redirect: 'manual',
  ...opts,
  headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
});

async function resetTables() {
  await pg.exec('DELETE FROM router_jobs; DELETE FROM transactions; DELETE FROM vouchers; DELETE FROM admin_sessions; DELETE FROM rate_limits;');
}

const DEVICE = { macAddress: 'aa:bb:cc:dd:ee:01', ipAddress: '10.5.0.20', ap: 'AP-1', ssid: 'METNET', radioId: '1' };

async function payAndPay(planId = '1h', phone = '0244123456') {
  const res = await api('/api/pay/initialize', {
    method: 'POST',
    body: JSON.stringify({ planId, phone, ...DEVICE, linkOrig: 'https://example.com/' }),
  });
  assert.equal(res.status, 200);
  return (await res.json()).reference;
}

function signedWebhook(event) {
  const raw = JSON.stringify(event);
  const sig = crypto.createHmac('sha512', config.paystack.secretKey).update(raw).digest('hex');
  return api('/api/pay/webhook', { method: 'POST', headers: { 'x-paystack-signature': sig }, body: raw });
}

const chargeSuccess = (reference) => ({ event: 'charge.success', data: { reference, status: 'success' } });

/* ───────────────────────── Setup ───────────────────────── */

before(async () => {
  pg = new PGlite();
  await pg.exec(fs.readFileSync(path.join(__dirname, '..', 'db', 'schema.sql'), 'utf8'));
  db.setDriver(db.createPgliteDriver(pg));
  installPaystackMock();
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  global.fetch = realFetch;
  await new Promise((r) => server.close(r));
  await db.closeDb();
});

beforeEach(async () => {
  await resetTables();
  paystackState.verifyStatus = 'success';
  paystackState.amountOverride = null;
  routerService.resetForTests();
});

/* ───────────────────────── Pure helpers ───────────────────────── */

test('normalizes Ghana mobile numbers and detects provider', () => {
  assert.deepEqual(normalizeGhanaPhone('024 412 3456'), { phone: '0244123456', provider: 'MTN' });
  assert.deepEqual(normalizeGhanaPhone('+233 20 123 4567'), { phone: '0201234567', provider: 'Telecel' });
  assert.deepEqual(normalizeGhanaPhone('0264123456'), { phone: '0264123456', provider: 'AT' });
  assert.throws(() => normalizeGhanaPhone('0111234567'), /MTN, Telecel or AT/);
  assert.throws(() => normalizeGhanaPhone('12345'), /10-digit/);
});

test('normalizes MAC and IP and rejects junk', () => {
  assert.equal(normalizeMac('aa-bb-cc-dd-ee-ff'), 'AA:BB:CC:DD:EE:FF');
  assert.throws(() => normalizeMac('not-a-mac'), /MAC/);
  assert.equal(normalizeIp('192.168.8.10'), '192.168.8.10');
  assert.throws(() => normalizeIp('999.1.1.1'), /IP/);
});

test('voucher codes use WIF- plus 6 unambiguous characters', () => {
  assert.equal(db.isValidCodeFormat('WIF-9X2K7P'), true);
  assert.equal(db.isValidCodeFormat('WIF-0OI1LL'), false); // excluded characters
  assert.equal(db.isValidCodeFormat('wif-9x2k7p'), false);
  assert.equal(db.normalizeCode(' wif-9x2 k7p '), 'WIF-9X2K7P');
});

/* ───────────────────────── Plans & payments ───────────────────────── */

test('GET /api/plans returns the five GHS packages', async () => {
  const body = await (await api('/api/plans')).json();
  assert.deepEqual(body.plans.map((p) => p.id), ['1h', '3h', '24h', '7d', '30d']);
  assert.deepEqual(body.plans.map((p) => p.priceGhs), [2, 5, 10, 40, 120]);
  assert.ok(body.plans.every((p) => p.unlimited === true));
});

test('initialize creates a pending transaction and charges pesewas via mobile money', async () => {
  const reference = await payAndPay('3h');
  const tx = await db.getTransactionByReference(reference);
  assert.equal(tx.status, 'pending');
  assert.equal(tx.amount_pesewas, 500);
  assert.equal(tx.currency, 'GHS');
});

test('initialize rejects invalid input with clear messages', async () => {
  const bad = await api('/api/pay/initialize', { method: 'POST', body: JSON.stringify({ planId: '1h', phone: '123', ...DEVICE }) });
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /10-digit/);
  const noPlan = await api('/api/pay/initialize', { method: 'POST', body: JSON.stringify({ planId: 'x', phone: '0244123456', ...DEVICE }) });
  assert.equal(noPlan.status, 400);
});

test('webhook rejects a bad signature', async () => {
  const res = await api('/api/pay/webhook', {
    method: 'POST',
    headers: { 'x-paystack-signature': 'deadbeef' },
    body: JSON.stringify(chargeSuccess('WIFI-X')),
  });
  assert.equal(res.status, 401);
});

test('a paid webhook issues one voucher and queues one router job; repeats change nothing', async () => {
  const reference = await payAndPay('1h');
  for (let i = 0; i < 3; i += 1) {
    const res = await signedWebhook(chargeSuccess(reference));
    assert.equal(res.status, 200);
  }
  const tx = await db.getTransactionByReference(reference);
  assert.equal(tx.status, 'success');
  const vouchers = await pg.query('SELECT * FROM vouchers');
  assert.equal(vouchers.rows.length, 1);
  const jobs = await pg.query('SELECT * FROM router_jobs');
  assert.equal(jobs.rows.length, 1);
  assert.equal(jobs.rows[0].duration_minutes, 60);
});

test('browser verify after the webhook does not create a second voucher', async () => {
  const reference = await payAndPay('24h');
  await signedWebhook(chargeSuccess(reference));
  const res = await api(`/api/pay/verify?reference=${reference}`);
  assert.equal(res.status, 302);
  assert.match(res.headers.get('location'), /success\.html\?reference=/);
  assert.equal((await pg.query('SELECT COUNT(*)::int AS n FROM vouchers')).rows[0].n, 1);
});

test('pending Paystack status keeps the transaction pending and queues nothing', async () => {
  paystackState.verifyStatus = 'pending';
  const reference = await payAndPay('1h');
  await api(`/api/pay/verify?reference=${reference}`);
  assert.equal((await db.getTransactionByReference(reference)).status, 'pending');
  assert.equal((await pg.query('SELECT COUNT(*)::int AS n FROM router_jobs')).rows[0].n, 0);
});

test('amount mismatch is never fulfilled', async () => {
  paystackState.amountOverride = 1;
  const reference = await payAndPay('7d');
  await signedWebhook(chargeSuccess(reference));
  assert.notEqual((await db.getTransactionByReference(reference)).status, 'success');
  assert.equal((await pg.query('SELECT COUNT(*)::int AS n FROM vouchers')).rows[0].n, 0);
});

test('receipt reveals the voucher only after payment and the relay authorizes it', async () => {
  const reference = await payAndPay('1h');
  let receipt = await (await api(`/api/pay/receipt?reference=${reference}`)).json();
  assert.equal(receipt.status, 'pending');
  assert.equal(receipt.voucherCode, undefined);

  await signedWebhook(chargeSuccess(reference));
  receipt = await (await api(`/api/pay/receipt?reference=${reference}`)).json();
  assert.equal(receipt.status, 'success');
  assert.match(receipt.voucherCode, /^WIF-[2-9A-HJ-KM-NP-Z]{6}$/);
  assert.equal(receipt.online, false);

  assert.equal(await processBatch(), 1);
  receipt = await (await api(`/api/pay/receipt?reference=${reference}`)).json();
  assert.equal(receipt.online, true);
  const sessions = routerService.getMockSessions();
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].mac, 'AA:BB:CC:DD:EE:01');
  assert.equal(sessions[0].durationMinutes, 60);
});

/* ───────────────────────── Relay queue ───────────────────────── */

test('a failing router is retried with backoff and gives up after the limit', async () => {
  const reference = await payAndPay('1h');
  await signedWebhook(chargeSuccess(reference));

  const original = routerService.authorizeClient;
  routerService.authorizeClient = async () => { throw new routerService.RouterError('router down'); };
  try {
    await processBatch();
    let job = (await pg.query('SELECT * FROM router_jobs')).rows[0];
    assert.equal(job.status, 'pending');
    assert.equal(job.attempts, 1);
    assert.match(job.last_error, /router down/);

    // Backoff: a job that just failed is not claimed again immediately.
    assert.equal(await processBatch(), 0);

    // Simulate the backoff elapsing for each remaining attempt.
    for (let i = 0; i < db.MAX_JOB_ATTEMPTS; i += 1) {
      await pg.query("UPDATE router_jobs SET updated_at = now() - interval '10 minutes'");
      await processBatch();
    }
    job = (await pg.query('SELECT * FROM router_jobs')).rows[0];
    assert.equal(job.status, 'failed');
  } finally {
    routerService.authorizeClient = original;
  }
});

/* ───────────────────────── Voucher re-login ───────────────────────── */

async function issueVoucher(planId = '24h') {
  const reference = await payAndPay(planId);
  await signedWebhook(chargeSuccess(reference));
  const code = (await pg.query('SELECT code FROM vouchers')).rows[0].code;
  await processBatch();
  return code;
}

test('voucher login re-authorizes a new MAC/IP for a valid voucher', async () => {
  const code = await issueVoucher();
  const stop = startWorker({ pollMs: 100 });
  try {
    const res = await api('/api/voucher/login', {
      method: 'POST',
      body: JSON.stringify({ voucherCode: code.toLowerCase(), macAddress: '11-22-33-44-55-66', ipAddress: '10.9.9.9', ap: 'AP-2', ssid: 'METNET', radioId: '2' }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.ok(body.remainingMinutes > 1400);
    const v = await db.getVoucherByCode(code);
    assert.equal(v.last_mac, '11:22:33:44:55:66');
    assert.equal(v.last_ip, '10.9.9.9');
    const session = routerService.getMockSessions().find((s) => s.mac === '11:22:33:44:55:66');
    assert.ok(session, 'router session recorded for the new device');
  } finally {
    stop();
  }
});

test('voucher login returns 503 with a retry message when no relay is running', async () => {
  const code = await issueVoucher();
  // Issuing the voucher drained the queue. Queue a fresh login with nothing processing it.
  const voucher = await db.getVoucherByCode(code);
  await db.queueVoucherLogin(voucher, { mac: '22:22:22:22:22:22', ip: '10.1.1.1' });
  const res = await api('/api/voucher/login', {
    method: 'POST',
    body: JSON.stringify({ voucherCode: code, macAddress: '22:22:22:22:22:22', ipAddress: '10.1.1.1' }),
  });
  assert.equal(res.status, 503);
  assert.match((await res.json()).error, /press Connect again/);
});

test('voucher login rejects unknown and malformed codes', async () => {
  const bad = await api('/api/voucher/login', { method: 'POST', body: JSON.stringify({ voucherCode: 'nope', ...DEVICE }) });
  assert.equal(bad.status, 400);
  const unknown = await api('/api/voucher/login', { method: 'POST', body: JSON.stringify({ voucherCode: 'WIF-AAAAAA', ...DEVICE }) });
  assert.equal(unknown.status, 404);
});

test('expired vouchers are refused', async () => {
  const code = await issueVoucher();
  await db.expireVoucherForTests(code);
  const res = await api('/api/voucher/login', { method: 'POST', body: JSON.stringify({ voucherCode: code, ...DEVICE }) });
  assert.equal(res.status, 410);
});

test('revoked vouchers cannot log in', async () => {
  const code = await issueVoucher();
  assert.equal(await db.revokeVoucher(code), true);
  const res = await api('/api/voucher/login', { method: 'POST', body: JSON.stringify({ voucherCode: code, ...DEVICE }) });
  assert.equal(res.status, 404);
});

test('voucher login is rate limited to 10 attempts per window', async () => {
  let last;
  for (let i = 0; i < 11; i += 1) {
    last = await api('/api/voucher/login', { method: 'POST', body: JSON.stringify({ voucherCode: 'WIF-AAAAAA', ...DEVICE }) });
  }
  assert.equal(last.status, 429);
});

/* ───────────────────────── Misc routing ───────────────────────── */

test('unknown API routes return JSON 404 and unknown pages redirect to the portal', async () => {
  const api404 = await api('/api/nope');
  assert.equal(api404.status, 404);
  assert.equal((await api404.json()).error, 'Not found');
  const page = await api('/generate_204?x=1');
  assert.equal(page.status, 302);
  assert.equal(page.headers.get('location'), '/index.html?x=1');
});

/* ───────────────────────── Admin dashboard ───────────────────────── */

async function adminToken() {
  const res = await api('/admin/api/login', {
    method: 'POST',
    body: JSON.stringify({ username: 'admin', password: 'unit-test-admin-pass' }),
  });
  assert.equal(res.status, 200);
  return (await res.json()).token;
}

const auth = (token) => ({ headers: { Authorization: `Bearer ${token}` } });

test('admin API requires a session token', async () => {
  assert.equal((await api('/admin/api/stats')).status, 401);
  assert.equal((await api('/admin/api/stats', auth('f'.repeat(64)))).status, 401);
});

test('admin sign-in rejects wrong credentials and issues a stored, hashed session', async () => {
  const bad = await api('/admin/api/login', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'nope' }) });
  assert.equal(bad.status, 401);
  const token = await adminToken();
  const row = (await pg.query('SELECT token_hash FROM admin_sessions')).rows[0];
  assert.notEqual(row.token_hash, token, 'raw token must never be stored');
  assert.equal((await api('/admin/api/stats', auth(token))).status, 200);
});

test('admin stats and transactions load, and phone numbers are masked', async () => {
  await issueVoucher('1h');
  const token = await adminToken();
  const stats = await (await api('/admin/api/stats', auth(token))).json();
  assert.equal(stats.totals.paidCount, 1);
  assert.equal(stats.totals.revenuePesewas, 200);
  assert.equal(stats.vouchers.active, 1);

  const txs = await (await api('/admin/api/transactions?filter=success', auth(token))).json();
  assert.equal(txs.rows.length, 1);
  assert.equal(txs.rows[0].phone, '024****456');
});

test('admin can revoke a voucher once, and logout ends the session', async () => {
  const code = await issueVoucher('1h');
  const token = await adminToken();
  const first = await api(`/admin/api/vouchers/${code}/revoke`, { method: 'POST', ...auth(token) });
  assert.equal(first.status, 200);
  const second = await api(`/admin/api/vouchers/${code}/revoke`, { method: 'POST', ...auth(token) });
  assert.equal(second.status, 404);

  assert.equal((await api('/admin/api/logout', { method: 'POST', ...auth(token) })).status, 200);
  assert.equal((await api('/admin/api/stats', auth(token))).status, 401);
});

test('admin sign-in is rate limited after repeated failures', async () => {
  let last;
  for (let i = 0; i < 11; i += 1) {
    last = await api('/admin/api/login', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'wrong' }) });
  }
  assert.equal(last.status, 429);
});

test('the admin page itself is public but holds no data', async () => {
  const res = await api('/admin/');
  assert.equal(res.status, 200);
  assert.match(await res.text(), /<form|sign in/i);
});
