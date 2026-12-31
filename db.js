'use strict';

/**
 * SQLite persistence layer (better-sqlite3).
 *
 * Tables:
 *   plans         – sellable packages (seeded on first run)
 *   transactions  – one row per payment attempt, keyed by Paystack reference
 *   vouchers      – one row per paid purchase; the code is what customers type
 *
 * All access goes through the exported functions so the rest of the app never
 * touches SQL directly. To move to PostgreSQL/Supabase later, re-implement these
 * functions against the new driver; the schema maps 1:1.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');

// Excludes 0/O and 1/I/L to avoid misreading on printed or shared codes.
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const VOUCHER_PREFIX = 'WIF-';
const VOUCHER_BODY_LENGTH = 6;
const VOUCHER_PATTERN = /^WIF-[2-9A-HJ-KM-NP-Z]{6}$/;

const DEFAULT_PLANS = [
  { id: '1h', name: '1 Hour', description: 'Quick Browse', duration_minutes: 60, price_pesewas: 200, sort_order: 1 },
  { id: '3h', name: '3 Hours', description: 'Short Session', duration_minutes: 180, price_pesewas: 500, sort_order: 2 },
  { id: '24h', name: '24 Hours', description: 'Daily Pass', duration_minutes: 1440, price_pesewas: 1000, sort_order: 3 },
  { id: '7d', name: '7 Days', description: 'Weekly Pass', duration_minutes: 10080, price_pesewas: 4000, sort_order: 4 },
  { id: '30d', name: '30 Days', description: 'Monthly Pass', duration_minutes: 43200, price_pesewas: 12000, sort_order: 5 },
];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS plans (
  id               TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  description      TEXT NOT NULL DEFAULT '',
  duration_minutes INTEGER NOT NULL CHECK (duration_minutes > 0),
  price_pesewas    INTEGER NOT NULL CHECK (price_pesewas > 0),
  active           INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  sort_order       INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS vouchers (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  code                 TEXT NOT NULL UNIQUE,
  plan_id              TEXT NOT NULL REFERENCES plans(id),
  transaction_ref      TEXT UNIQUE,
  duration_minutes     INTEGER NOT NULL,
  status               TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  last_mac             TEXT,
  last_ip              TEXT,
  router_authorized_at TEXT,
  created_at           TEXT NOT NULL,
  expires_at           TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_vouchers_expires ON vouchers(expires_at);

CREATE TABLE IF NOT EXISTS transactions (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  reference         TEXT NOT NULL UNIQUE,
  plan_id           TEXT NOT NULL REFERENCES plans(id),
  phone             TEXT NOT NULL,
  email             TEXT,
  mac               TEXT NOT NULL,
  ip                TEXT NOT NULL,
  ap                TEXT,
  ssid              TEXT,
  radio_id          TEXT,
  link_login        TEXT,
  link_orig         TEXT,
  amount_pesewas    INTEGER NOT NULL,
  currency          TEXT NOT NULL DEFAULT 'GHS',
  status            TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'success', 'failed')),
  paystack_status   TEXT,
  access_code       TEXT,
  authorization_url TEXT,
  voucher_id        INTEGER REFERENCES vouchers(id),
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  paid_at           TEXT
);
CREATE INDEX IF NOT EXISTS idx_transactions_status ON transactions(status);
`;

let db = null;

function nowIso() {
  return new Date().toISOString();
}

/** Opens (or creates) the database, applies the schema and seeds default plans. */
function init(dbPath) {
  if (db) return db;
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }
  db = new Database(dbPath);
  if (dbPath !== ':memory:') db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.exec(SCHEMA);

  const count = db.prepare('SELECT COUNT(*) AS n FROM plans').get().n;
  if (count === 0) {
    const insert = db.prepare(`
      INSERT INTO plans (id, name, description, duration_minutes, price_pesewas, active, sort_order)
      VALUES (@id, @name, @description, @duration_minutes, @price_pesewas, 1, @sort_order)`);
    db.transaction((rows) => rows.forEach((r) => insert.run(r)))(DEFAULT_PLANS);
  }
  return db;
}

function conn() {
  if (!db) throw new Error('Database not initialised. Call db.init() first.');
  return db;
}

function close() {
  if (db) {
    db.close();
    db = null;
  }
}

/* ───────────────────────────── Plans ───────────────────────────── */

function getActivePlans() {
  return conn().prepare('SELECT * FROM plans WHERE active = 1 ORDER BY sort_order, duration_minutes').all();
}

function getPlan(planId) {
  return conn().prepare('SELECT * FROM plans WHERE id = ? AND active = 1').get(planId) || null;
}

/* ─────────────────────────── Transactions ─────────────────────────── */

function createPendingTransaction(data) {
  const ts = nowIso();
  conn()
    .prepare(`
      INSERT INTO transactions
        (reference, plan_id, phone, email, mac, ip, ap, ssid, radio_id, link_login, link_orig,
         amount_pesewas, currency, status, created_at, updated_at)
      VALUES
        (@reference, @plan_id, @phone, @email, @mac, @ip, @ap, @ssid, @radio_id, @link_login, @link_orig,
         @amount_pesewas, @currency, 'pending', @ts, @ts)`)
    .run({
      email: null, ap: null, ssid: null, radio_id: null, link_login: null, link_orig: null,
      ...data,
      ts,
    });
  return getTransactionByReference(data.reference);
}

function getTransactionByReference(reference) {
  return conn().prepare('SELECT * FROM transactions WHERE reference = ?').get(reference) || null;
}

function setTransactionInitialized(reference, { accessCode, authorizationUrl }) {
  conn()
    .prepare('UPDATE transactions SET access_code = ?, authorization_url = ?, updated_at = ? WHERE reference = ?')
    .run(accessCode || null, authorizationUrl || null, nowIso(), reference);
}

function markTransactionFailed(reference, paystackStatus) {
  conn()
    .prepare(`UPDATE transactions SET status = 'failed', paystack_status = ?, updated_at = ?
              WHERE reference = ? AND status = 'pending'`)
    .run(paystackStatus || null, nowIso(), reference);
}

/* ─────────────────────────── Vouchers ─────────────────────────── */

function generateCode() {
  let body = '';
  const bytes = crypto.randomBytes(VOUCHER_BODY_LENGTH);
  for (let i = 0; i < VOUCHER_BODY_LENGTH; i += 1) {
    body += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return VOUCHER_PREFIX + body;
}

function normalizeCode(input) {
  return String(input || '').toUpperCase().replace(/\s+/g, '').trim();
}

function isValidCodeFormat(code) {
  return VOUCHER_PATTERN.test(code);
}

function getVoucherByCode(code) {
  return conn().prepare('SELECT * FROM vouchers WHERE code = ?').get(code) || null;
}

function getVoucherById(id) {
  return conn().prepare('SELECT * FROM vouchers WHERE id = ?').get(id) || null;
}

/**
 * Atomically marks a transaction as paid and creates its voucher.
 * Idempotent: a repeat call returns the existing voucher with `created: false`.
 * @returns {{ transaction, voucher, created: boolean }}
 */
function fulfilPayment(reference, { paystackStatus, paidAt }) {
  const database = conn();
  return database.transaction(() => {
    const tx = getTransactionByReference(reference);
    if (!tx) throw new Error(`Unknown transaction reference: ${reference}`);

    if (tx.status === 'success' && tx.voucher_id) {
      return { transaction: tx, voucher: getVoucherById(tx.voucher_id), created: false };
    }
    if (tx.status === 'failed') throw new Error('Transaction already marked failed');

    const plan = database.prepare('SELECT * FROM plans WHERE id = ?').get(tx.plan_id);
    if (!plan) throw new Error(`Plan no longer exists: ${tx.plan_id}`);

    let code;
    do {
      code = generateCode();
    } while (database.prepare('SELECT 1 FROM vouchers WHERE code = ?').get(code));

    const ts = nowIso();
    const expiresAt = new Date(Date.now() + plan.duration_minutes * 60 * 1000).toISOString();
    const info = database
      .prepare(`INSERT INTO vouchers
                  (code, plan_id, transaction_ref, duration_minutes, status, last_mac, last_ip, created_at, expires_at)
                VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?)`)
      .run(code, plan.id, reference, plan.duration_minutes, tx.mac, tx.ip, ts, expiresAt);

    database
      .prepare(`UPDATE transactions
                SET status = 'success', paystack_status = ?, voucher_id = ?, paid_at = ?, updated_at = ?
                WHERE reference = ?`)
      .run(paystackStatus || 'success', info.lastInsertRowid, paidAt || ts, ts, reference);

    return {
      transaction: getTransactionByReference(reference),
      voucher: getVoucherById(info.lastInsertRowid),
      created: true,
    };
  })();
}

function markVoucherAuthorized(voucherId) {
  conn().prepare('UPDATE vouchers SET router_authorized_at = ? WHERE id = ?').run(nowIso(), voucherId);
}

/** Records the device currently using a voucher (used on re-login after MAC/IP change). */
function bindVoucherToDevice(voucherId, mac, ip) {
  conn().prepare('UPDATE vouchers SET last_mac = ?, last_ip = ? WHERE id = ?').run(mac, ip, voucherId);
}

/** Test-only: forces a voucher's expiry into the past. Refuses outside NODE_ENV=test. */
function expireVoucherForTests(code) {
  if (process.env.NODE_ENV !== 'test') throw new Error('expireVoucherForTests is test-only');
  conn().prepare('UPDATE vouchers SET expires_at = ? WHERE code = ?')
    .run(new Date(Date.now() - 60 * 1000).toISOString(), code);
}

function isVoucherExpired(voucher, now = Date.now()) {
  return new Date(voucher.expires_at).getTime() <= now;
}

/** Remaining whole minutes (minimum 1), or 0 if expired. */
function remainingMinutes(voucher, now = Date.now()) {
  const ms = new Date(voucher.expires_at).getTime() - now;
  if (ms <= 0) return 0;
  return Math.max(1, Math.floor(ms / 60000));
}

/* ───────────────────────────── Admin queries ───────────────────────────── */

function startOfTodayIso() {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  return d.toISOString();
}

/** Aggregate figures for the dashboard header cards and the per-plan table. */
function getDashboardStats() {
  const database = conn();
  const totals = database.prepare(`
    SELECT
      SUM(CASE WHEN status = 'success' THEN amount_pesewas END) AS revenue_pesewas,
      SUM(CASE WHEN status = 'success' AND paid_at >= @today THEN amount_pesewas END) AS revenue_today_pesewas,
      SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS paid_count,
      SUM(CASE WHEN status = 'success' AND paid_at >= @today THEN 1 ELSE 0 END) AS paid_today_count,
      SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending_count,
      SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed_count
    FROM transactions`).get({ today: startOfTodayIso() });

  const vouchers = database.prepare(`
    SELECT
      SUM(CASE WHEN status = 'active' AND expires_at > @now THEN 1 ELSE 0 END) AS active_count,
      SUM(CASE WHEN status = 'revoked' THEN 1 ELSE 0 END) AS revoked_count,
      COUNT(*) AS total_count
    FROM vouchers`).get({ now: nowIso() });

  const byPlan = database.prepare(`
    SELECT p.id, p.name, COUNT(t.id) AS sold, SUM(t.amount_pesewas) AS revenue_pesewas
    FROM plans p
    LEFT JOIN transactions t ON t.plan_id = p.id AND t.status = 'success'
    GROUP BY p.id
    ORDER BY p.sort_order`).all();

  return { totals, vouchers, byPlan };
}

/** Transactions, newest first. filter: all | pending | success | failed */
function listTransactions({ filter = 'all', limit = 50, offset = 0 } = {}) {
  const params = { limit, offset };
  let where = '';
  if (filter !== 'all') {
    where = 'WHERE t.status = @status';
    params.status = filter;
  }
  return conn().prepare(`
    SELECT t.reference, t.status, t.phone, t.mac, t.ip, t.amount_pesewas, t.paystack_status,
           t.created_at, t.paid_at, p.name AS plan_name, v.code AS voucher_code
    FROM transactions t
    JOIN plans p ON p.id = t.plan_id
    LEFT JOIN vouchers v ON v.id = t.voucher_id
    ${where}
    ORDER BY t.created_at DESC, t.id DESC
    LIMIT @limit OFFSET @offset`).all(params);
}

/** Vouchers, newest first, with a computed state. filter: all | active | expired | revoked */
function listVouchers({ filter = 'all', limit = 50, offset = 0 } = {}) {
  const now = nowIso();
  const stateSql = `CASE WHEN v.status = 'revoked' THEN 'revoked'
                         WHEN v.expires_at <= @now THEN 'expired'
                         ELSE 'active' END`;
  const params = { limit, offset, now };
  let where = '';
  if (filter !== 'all') {
    where = `WHERE ${stateSql} = @state`;
    params.state = filter;
  }
  return conn().prepare(`
    SELECT v.code, v.duration_minutes, v.last_mac, v.last_ip, v.created_at, v.expires_at,
           v.router_authorized_at, ${stateSql} AS state,
           p.name AS plan_name, t.phone, t.reference
    FROM vouchers v
    JOIN plans p ON p.id = v.plan_id
    LEFT JOIN transactions t ON t.voucher_id = v.id
    ${where}
    ORDER BY v.created_at DESC, v.id DESC
    LIMIT @limit OFFSET @offset`).all(params);
}

/** Revokes an active voucher so it can no longer be used to reconnect. Returns true if changed. */
function revokeVoucher(code) {
  const info = conn()
    .prepare("UPDATE vouchers SET status = 'revoked' WHERE code = ? AND status = 'active'")
    .run(code);
  return info.changes > 0;
}

module.exports = {
  getDashboardStats,
  listTransactions,
  listVouchers,
  revokeVoucher,
  init,
  close,
  getActivePlans,
  getPlan,
  createPendingTransaction,
  getTransactionByReference,
  setTransactionInitialized,
  markTransactionFailed,
  fulfilPayment,
  markVoucherAuthorized,
  bindVoucherToDevice,
  getVoucherByCode,
  getVoucherById,
  normalizeCode,
  isValidCodeFormat,
  isVoucherExpired,
  remainingMinutes,
  expireVoucherForTests,
  DEFAULT_PLANS,
};
