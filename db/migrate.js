'use strict';

/**
 * Applies db/schema.sql to the database in DATABASE_URL. Safe to run repeatedly.
 *   npm run db:migrate
 * Supabase users can instead paste schema.sql into the SQL editor (it is already applied
 * to the METNET Supabase project).
 */
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const { config } = require('../config');

async function main() {
  if (!config.database.url) throw new Error('DATABASE_URL is not set');
  const pool = new Pool({
    connectionString: config.database.url,
    ssl: config.database.ssl ? { rejectUnauthorized: false } : false,
    max: 1,
  });
  try {
    const sql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
    await pool.query(sql);
    console.log('Schema applied.');
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error('Migration failed:', err.message);
  process.exit(1);
});
