'use strict';

/**
 * On-site relay. Run this on a machine that can reach the MikroTik / Omada controller
 * (for example a Raspberry Pi or a PC on the hotspot LAN). It needs the same .env as
 * the web app, with DATABASE_URL pointing at the shared Supabase database:
 *
 *   npm run relay
 *
 * The web app (on Vercel) queues each router login. This process applies it.
 */

const { config, validateConfig } = require('./config');
const { initDatabase, closeDatabase } = require('./db/pool');
const { startWorker } = require('./relayWorker');
const routerService = require('./routerService');

function main() {
  const problems = validateConfig();
  if (problems.length) {
    console.error('Configuration errors:\n - ' + problems.join('\n - '));
    process.exit(1);
  }
  initDatabase();
  console.log(`METNET relay started. Router: ${routerService.activeAdapterName()}`);
  const stop = startWorker({ pollMs: config.relay.pollMs });

  const shutdown = async () => {
    stop();
    await closeDatabase();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main();
