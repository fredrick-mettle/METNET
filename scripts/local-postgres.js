'use strict';

/**
 * Local development database: a real PostgreSQL wire-protocol server (PGlite) on
 * 127.0.0.1, with data kept in ./data/pglite. Use it instead of Supabase when you want
 * to test without a network connection. Never use it in production.
 *
 *   npm run db:local           # terminal 1 (leave running)
 *   DATABASE_URL=postgres://postgres@127.0.0.1:5432/postgres DATABASE_SSL=false npm run dev
 */
const fs = require('fs');
const path = require('path');
const { PGlite } = require('@electric-sql/pglite');
const { PGLiteSocketServer } = require('@electric-sql/pglite-socket');

const port = Number(process.env.LOCAL_PG_PORT) || 5432;
const dataDir = path.join(__dirname, '..', 'data', 'pglite');

async function main() {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = await PGlite.create({ dataDir });
  await db.exec(fs.readFileSync(path.join(__dirname, '..', 'db', 'schema.sql'), 'utf8'));

  const server = new PGLiteSocketServer({ db, port, host: '127.0.0.1', maxConnections: 10 });
  await server.start();
  console.log(`Local Postgres ready: postgres://postgres@127.0.0.1:${port}/postgres (DATABASE_SSL=false)`);

  const shutdown = async () => {
    await server.stop();
    await db.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('Local Postgres failed:', err);
  process.exit(1);
});
