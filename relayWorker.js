'use strict';

/**
 * Router worker. Takes queued router logins from Postgres and applies them on the
 * router through routerService. Runs either inside the web process (local dev) or
 * on a machine on the same network as the router (relay.js). Both can run at once:
 * the queue uses SKIP LOCKED, so each job is claimed by one worker only.
 */

const db = require('./db');
const routerService = require('./routerService');

/** Processes one batch. Returns the number of jobs handled. */
async function processBatch(limit = 10) {
  const jobs = await db.claimRouterJobs(limit);
  for (const job of jobs) {
    try {
      await routerService.authorizeClient({
        mac: job.mac,
        ip: job.ip,
        durationMinutes: job.duration_minutes,
        voucherCode: job.voucher_code,
        reference: job.transaction_ref,
        ap: job.ap,
        ssid: job.ssid,
        radioId: job.radio_id,
      });
      await db.completeRouterJob(job);
      console.log(`[relay] job ${job.id} authorized ${job.voucher_code} on ${job.mac}`);
    } catch (err) {
      const { giveUp } = await db.failRouterJob(job, err.message);
      console.error(
        `[relay] job ${job.id} failed (attempt ${job.attempts})${giveUp ? ', giving up' : ', will retry'}: ${err.message}`,
        err.cause ? `(${err.cause.message})` : '',
      );
    }
  }
  return jobs.length;
}

/** Runs processBatch on an interval. Returns a stop() function. */
function startWorker({ pollMs = 3000 } = {}) {
  let stopped = false;
  let timer = null;
  const tick = async () => {
    if (stopped) return;
    try {
      // Drain quickly while there is work, then wait for the next poll.
      let handled = 0;
      do {
        handled = await processBatch(10);
      } while (handled === 10 && !stopped);
    } catch (err) {
      console.error('[relay] poll failed:', err.message);
    }
    if (!stopped) timer = setTimeout(tick, pollMs);
  };
  tick();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}

module.exports = { processBatch, startWorker };
