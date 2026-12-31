'use strict';

/**
 * PostgreSQL persistence layer (Supabase in production).
 *
 * All SQL lives here. The rest of the app calls the async functions below and never
 * touches a driver directly. A driver is any object with:
 *   query(sql, params) -> Promise<rows[]>
 *   transaction(fn)    -> runs fn(tx) inside BEGIN/COMMIT, rolls back on throw
 *
 * Production uses `pg` (see createPgDriver). Tests use PGlite, an in-process Postgres.
 */

const crypto = require('crypto');

// Excludes 0/O and 1/I/L to avoid misreading on printed or shared codes.
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const VOUCHER_PREFIX = 'WIF-';
const VOUCHER_BODY_LENGTH = 6;
const VOUCHER_PATTERN = /^WIF-[2-9A-HJ-KM-NP-Z]{6}$/;

let driver = null;

/* ───────────────────────────── Drivers ───────────────────────────── */

/** Production driver backed by node-postgres. */
function createPgDriver(pool) {
  return {
    async query(sql, params = []) {
      const result = await pool.query(sql, params);
      return result.rows;
    },
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const tx = { query: async (sql, params = []) => (await client.query(sql, params)).rows };
        const result = await fn(tx);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

/** In-process driver used by the test suite. */
function createPgliteDriver(pglite) {
  return {
    async query(sql, params = []) {
      return (await pglite.query(sql, params)).rows;
    },
    async transaction(fn) {
      return pglite.transaction(async (t) =>
        fn({ query: async (sql, params = []) => (await t.query(sql, params)).rows }));
    },
    close: () => pglite.close(),
  };
}

function setDriver(d) {
  driver = d;
}

function conn() {
  if (!driver) throw new Error('Database not initialised. Call db.setDriver() first.');
  return driver;
}

async function closeDb() {
  if (driver) {
    await driver.close();
    driver = null;
  }
}

const nowDate = () => new Date();

/* ───────────────────────────── Plans ───────────────────────────── */

function getActivePlans() {
  return conn().query('SELECT * FROM plans WHERE active ORDER BY sort_order, duration_minutes');
}

async function getPlan(planId) {
  const rows = await conn().query('SELECT * FROM plans WHERE id = $1 AND active', [planId]);
  return rows[0] || null;
}

/* ─────────────────────────── Transactions ─────────────────────────── */

async function createPendingTransaction(data) {
  const rows = await conn().query(
    `INSERT INTO transactions
       (reference, plan_id, phone, email, mac, ip, ap, ssid, radio_id, link_login, link_orig,
        amount_pesewas, currency, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'pending')
     RETURNING *`,
    [
      data.reference, data.plan_id, data.phone, data.email || null, data.mac, data.ip,
      data.ap || null, data.ssid || null, data.radio_id || null,
      data.link_login || null, data.link_orig || null, data.amount_pesewas, data.currency || 'GHS',
    ],
  );
  return rows[0];
}

async function getTransactionByReference(reference) {
  const rows = await conn().query('SELECT * FROM transactions WHERE reference = $1', [reference]);
  return rows[0] || null;
}

async function setTransactionInitialized(reference, { accessCode, authorizationUrl }) {
  await conn().query(
    'UPDATE transactions SET access_code = $2, authorization_url = $3, updated_at = $4 WHERE reference = $1',
    [reference, accessCode || null, authorizationUrl || null, nowDate()],
  );
}

async function markTransactionFailed(reference, paystackStatus) {
  await conn().query(
    `UPDATE transactions SET status = 'failed', paystack_status = $2, updated_at = $3
     WHERE reference = $1 AND status = 'pending'`,
    [reference, paystackStatus || null, nowDate()],
  );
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

async function getVoucherByCode(code) {
  const rows = await conn().query('SELECT * FROM vouchers WHERE code = $1', [code]);
  return rows[0] || null;
}

async function getVoucherById(id) {
  const rows = await conn().query('SELECT * FROM vouchers WHERE id = $1', [id]);
  return rows[0] || null;
}

/** Queues a router login. Runs inside whichever transaction the caller provides. */
async function enqueueRouterJob(tx, { voucherId, mac, ip, ap, ssid, radioId, durationMinutes }) {
  const rows = await tx.query(
    `INSERT INTO router_jobs (voucher_id, mac, ip, ap, ssid, radio_id, duration_minutes)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [voucherId, mac, ip, ap || null, ssid || null, radioId || null, durationMinutes],
  );
  return rows[0];
}

/**
 * Atomically marks a transaction as paid, creates its voucher and queues the router login.
 * Row locking makes this safe when the browser verify and the webhook arrive together:
 * whichever runs second sees status 'success' and changes nothing.
 * @returns {Promise<{ transaction, voucher, created: boolean }>}
 */
function fulfilPayment(reference, { paystackStatus, paidAt }) {
  return conn().transaction(async (tx) => {
    const locked = await tx.query('SELECT * FROM transactions WHERE reference = $1 FOR UPDATE', [reference]);
    const row = locked[0];
    if (!row) throw new Error(`Unknown transaction reference: ${reference}`);

    if (row.status === 'success' && row.voucher_id) {
      const [voucher] = await tx.query('SELECT * FROM vouchers WHERE id = $1', [row.voucher_id]);
      return { transaction: row, voucher, created: false };
    }
    if (row.status === 'failed') throw new Error('Transaction already marked failed');

    const [plan] = await tx.query('SELECT * FROM plans WHERE id = $1', [row.plan_id]);
    if (!plan) throw new Error(`Plan no longer exists: ${row.plan_id}`);

    let code;
    do {
      code = generateCode();
    } while ((await tx.query('SELECT 1 FROM vouchers WHERE code = $1', [code])).length > 0);

    const now = nowDate();
    const expiresAt = new Date(now.getTime() + plan.duration_minutes * 60 * 1000);
    const [voucher] = await tx.query(
      `INSERT INTO vouchers (code, plan_id, transaction_ref, duration_minutes, status, last_mac, last_ip, created_at, expires_at)
       VALUES ($1, $2, $3, $4, 'active', $5, $6, $7, $8) RETURNING *`,
      [code, plan.id, reference, plan.duration_minutes, row.mac, row.ip, now, expiresAt],
    );

    const [updated] = await tx.query(
      `UPDATE transactions SET status = 'success', paystack_status = $2, voucher_id = $3,
              paid_at = $4, updated_at = $5
       WHERE reference = $1 RETURNING *`,
      [reference, paystackStatus || 'success', voucher.id, paidAt ? new Date(paidAt) : now, now],
    );

    await enqueueRouterJob(tx, {
      voucherId: voucher.id,
      mac: row.mac,
      ip: row.ip,
      ap: row.ap,
      ssid: row.ssid,
      radioId: row.radio_id,
      durationMinutes: plan.duration_minutes,
    });

    return { transaction: updated, voucher, created: true };
  });
}

/** Queues a fresh router login for an existing voucher (re-login after MAC/IP change). */
function queueVoucherLogin(voucher, { mac, ip, ap, ssid, radioId }, now = Date.now()) {
  const remaining = remainingMinutes(voucher, now);
  if (remaining < 1) throw new Error('Voucher has no time left');
  return conn().transaction(async (tx) => {
    await tx.query('UPDATE vouchers SET last_mac = $2, last_ip = $3 WHERE id = $1', [voucher.id, mac, ip]);
    return enqueueRouterJob(tx, {
      voucherId: voucher.id,
      mac,
      ip,
      ap,
      ssid,
      radioId,
      durationMinutes: remaining,
    });
  });
}

async function getRouterJob(id) {
  const rows = await conn().query('SELECT * FROM router_jobs WHERE id = $1', [id]);
  return rows[0] || null;
}

const JOB_LEASE_MS = 2 * 60 * 1000;

/**
 * Claims up to `limit` jobs for one worker. Uses SKIP LOCKED so several relays never
 * pick the same job. A job stuck in 'running' longer than the lease is claimed again.
 */
async function claimRouterJobs(limit = 10, now = Date.now()) {
  return conn().query(
    `WITH claimed AS (
       UPDATE router_jobs SET status = 'running', attempts = attempts + 1, updated_at = $2
       WHERE id IN (
         SELECT id FROM router_jobs
         WHERE (status = 'pending' AND updated_at <= $4::timestamptz - (attempts * INTERVAL '15 seconds'))
            OR (status = 'running' AND updated_at < $3)
         ORDER BY created_at
         LIMIT $1
         FOR UPDATE SKIP LOCKED
       )
       RETURNING *
     )
     SELECT c.*, v.code AS voucher_code, v.transaction_ref
     FROM claimed c JOIN vouchers v ON v.id = c.voucher_id
     ORDER BY c.created_at`,
    [limit, new Date(now), new Date(now - JOB_LEASE_MS), new Date(now)],
  );
}

async function completeRouterJob(job) {
  await conn().transaction(async (tx) => {
    const now = nowDate();
    await tx.query(
      "UPDATE router_jobs SET status = 'done', completed_at = $2, updated_at = $2, last_error = NULL WHERE id = $1",
      [job.id, now],
    );
    await tx.query('UPDATE vouchers SET router_authorized_at = $2 WHERE id = $1', [job.voucher_id, now]);
  });
}

/** Retries a failed attempt until MAX_JOB_ATTEMPTS, then marks the job failed. */
const MAX_JOB_ATTEMPTS = 5;
async function failRouterJob(job, errorMessage) {
  const giveUp = job.attempts >= MAX_JOB_ATTEMPTS;
  await conn().query(
    'UPDATE router_jobs SET status = $2, last_error = $3, updated_at = $4 WHERE id = $1',
    [job.id, giveUp ? 'failed' : 'pending', String(errorMessage).slice(0, 500), nowDate()],
  );
  // The attempt count is incremented on claim, so the backoff grows: 15 s, 30 s, 45 s, …
  return { giveUp };
}

/** Test-only: forces a voucher's expiry into the past. Refuses outside NODE_ENV=test. */
async function expireVoucherForTests(code) {
  if (process.env.NODE_ENV !== 'test') throw new Error('expireVoucherForTests is test-only');
  await conn().query('UPDATE vouchers SET expires_at = $2 WHERE code = $1', [code, new Date(Date.now() - 60 * 1000)]);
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

/* ───────────────────────────── Admin ───────────────────────────── */

function startOfTodayUtc() {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  return d;
}

/** Aggregate figures for the dashboard header cards and the per-plan table. */
async function getDashboardStats() {
  const database = conn();
  const [totals] = await database.query(
    `SELECT
       SUM(CASE WHEN status = 'success' THEN amount_pesewas END) AS revenue_pesewas,
       SUM(CASE WHEN status = 'success' AND paid_at >= $1 THEN amount_pesewas END) AS revenue_today_pesewas,
       COUNT(*) FILTER (WHERE status = 'success') AS paid_count,
       COUNT(*) FILTER (WHERE status = 'success' AND paid_at >= $1) AS paid_today_count,
       COUNT(*) FILTER (WHERE status = 'pending') AS pending_count,
       COUNT(*) FILTER (WHERE status = 'failed') AS failed_count
     FROM transactions`,
    [startOfTodayUtc()],
  );
  const [vouchers] = await database.query(
    `SELECT
       COUNT(*) FILTER (WHERE status = 'active' AND expires_at > $1) AS active_count,
       COUNT(*) FILTER (WHERE status = 'revoked') AS revoked_count,
       COUNT(*) AS total_count
     FROM vouchers`,
    [nowDate()],
  );
  const byPlan = await database.query(
    `SELECT p.id, p.name, COUNT(t.id) AS sold, COALESCE(SUM(t.amount_pesewas), 0) AS revenue_pesewas
     FROM plans p
     LEFT JOIN transactions t ON t.plan_id = p.id AND t.status = 'success'
     GROUP BY p.id, p.name, p.sort_order
     ORDER BY p.sort_order`,
  );
  return { totals, vouchers, byPlan };
}

/** Transactions, newest first. filter: all | pending | success | failed */
function listTransactions({ filter = 'all', limit = 50, offset = 0 } = {}) {
  const params = [limit, offset];
  let where = '';
  if (filter !== 'all') {
    where = 'WHERE t.status = $3';
    params.push(filter);
  }
  return conn().query(
    `SELECT t.reference, t.status, t.phone, t.mac, t.ip, t.amount_pesewas, t.paystack_status,
            t.created_at, t.paid_at, p.name AS plan_name, v.code AS voucher_code
     FROM transactions t
     JOIN plans p ON p.id = t.plan_id
     LEFT JOIN vouchers v ON v.id = t.voucher_id
     ${where}
     ORDER BY t.created_at DESC, t.id DESC
     LIMIT $1 OFFSET $2`,
    params,
  );
}

/** Vouchers, newest first, with a computed state. filter: all | active | expired | revoked */
function listVouchers({ filter = 'all', limit = 50, offset = 0 } = {}) {
  const stateSql = `CASE WHEN v.status = 'revoked' THEN 'revoked'
                         WHEN v.expires_at <= $3 THEN 'expired'
                         ELSE 'active' END`;
  const params = [limit, offset, nowDate()];
  let where = '';
  if (filter !== 'all') {
    where = `WHERE ${stateSql} = $4`;
    params.push(filter);
  }
  return conn().query(
    `SELECT v.code, v.duration_minutes, v.last_mac, v.last_ip, v.created_at, v.expires_at,
            v.router_authorized_at, ${stateSql} AS state,
            p.name AS plan_name, t.phone, t.reference
     FROM vouchers v
     JOIN plans p ON p.id = v.plan_id
     LEFT JOIN transactions t ON t.voucher_id = v.id
     ${where}
     ORDER BY v.created_at DESC, v.id DESC
     LIMIT $1 OFFSET $2`,
    params,
  );
}

/** Revokes an active voucher so it can no longer be used to reconnect. Returns true if changed. */
async function revokeVoucher(code) {
  const rows = await conn().query(
    "UPDATE vouchers SET status = 'revoked' WHERE code = $1 AND status = 'active' RETURNING id",
    [code],
  );
  return rows.length > 0;
}

async function createAdminSession(tokenHash, expiresAt) {
  await conn().query('DELETE FROM admin_sessions WHERE expires_at < $1', [nowDate()]);
  await conn().query('INSERT INTO admin_sessions (token_hash, expires_at) VALUES ($1, $2)', [tokenHash, expiresAt]);
}

async function isAdminSessionValid(tokenHash) {
  const rows = await conn().query(
    'SELECT 1 FROM admin_sessions WHERE token_hash = $1 AND expires_at > $2',
    [tokenHash, nowDate()],
  );
  return rows.length > 0;
}

async function deleteAdminSession(tokenHash) {
  await conn().query('DELETE FROM admin_sessions WHERE token_hash = $1', [tokenHash]);
}

/* ─────────────────────────── Rate limiting ─────────────────────────── */

/** Hits in the current fixed window for `key` (0 if none). */
async function peekRateLimit(key, windowMs, now = Date.now()) {
  const rows = await conn().query(
    'SELECT hits, window_start FROM rate_limits WHERE key = $1',
    [key],
  );
  const row = rows[0];
  if (!row || new Date(row.window_start).getTime() <= now - windowMs) return 0;
  return Number(row.hits);
}

/** Records one hit for `key` and returns the hit count in the current window. */
async function recordRateLimitHit(key, windowMs, now = Date.now()) {
  const rows = await conn().query(
    `INSERT INTO rate_limits (key, window_start, hits) VALUES ($1, $2, 1)
     ON CONFLICT (key) DO UPDATE SET
       window_start = CASE WHEN rate_limits.window_start <= $3 THEN $2 ELSE rate_limits.window_start END,
       hits         = CASE WHEN rate_limits.window_start <= $3 THEN 1 ELSE rate_limits.hits + 1 END
     RETURNING hits`,
    [key, new Date(now), new Date(now - windowMs)],
  );
  return Number(rows[0].hits);
}

async function clearRateLimit(key) {
  await conn().query('DELETE FROM rate_limits WHERE key = $1', [key]);
}

module.exports = {
  createPgDriver,
  createPgliteDriver,
  setDriver,
  closeDb,
  getActivePlans,
  getPlan,
  createPendingTransaction,
  getTransactionByReference,
  setTransactionInitialized,
  markTransactionFailed,
  fulfilPayment,
  queueVoucherLogin,
  getRouterJob,
  claimRouterJobs,
  completeRouterJob,
  failRouterJob,
  getVoucherByCode,
  getVoucherById,
  normalizeCode,
  isValidCodeFormat,
  isVoucherExpired,
  remainingMinutes,
  expireVoucherForTests,
  getDashboardStats,
  listTransactions,
  listVouchers,
  revokeVoucher,
  createAdminSession,
  isAdminSessionValid,
  deleteAdminSession,
  peekRateLimit,
  recordRateLimitHit,
  clearRateLimit,
  MAX_JOB_ATTEMPTS,
};
