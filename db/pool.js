'use strict';

/** Creates the node-postgres pool used in production (Supabase). */
const { Pool } = require('pg');
const { config } = require('../config');
const db = require('../db');

let pool = null;

/** Idempotent: connects the shared db module to Postgres once per process. */
function initDatabase() {
  if (!pool) {
    if (!config.database.url) throw new Error('DATABASE_URL is not set');
    pool = new Pool({
      connectionString: config.database.url,
      max: config.database.poolMax,
      // Supabase presents a certificate chain Node does not trust by default.
      ssl: config.database.ssl ? { rejectUnauthorized: false } : false,
      idleTimeoutMillis: 10000,
    });
    pool.on('error', (err) => console.error('[db] idle client error:', err.message));
    db.setDriver(db.createPgDriver(pool));
  }
  return db;
}

async function closeDatabase() {
  if (pool) {
    const p = pool;
    pool = null;
    await p.end();
  }
  await db.closeDb().catch(() => {});
}

module.exports = { initDatabase, closeDatabase };
