const actions = require('../services/actions.service');
const webhook = require('../services/webhook.service');
const sweep = require('../services/sweep.service');

/* Every few seconds: send the status updates that are due (retries), put on the tills any order
   that was kept but could not be written when it came in, and clear off the tills orders that
   Foodpanda cancelled without telling us (not answered in time; once a minute, their cancelled list). */

let timer = null;
let running = false;

const tick = async () => {
  if (running) return;
  running = true;
  try {
    await actions.processDue();
    await webhook.retryUnwritten();
    await sweep.expireUnanswered();
    await sweep.sweepCancelled();
  } catch (err) {
    console.error('[foodpanda-worker]', err?.message || err);
  } finally {
    running = false;
  }
};

const startFoodpandaWorker = ({ intervalMs = 5000 } = {}) => {
  if (timer) return;
  console.log(`[foodpanda-worker] started (every ${intervalMs / 1000}s)`);
  setTimeout(tick, 3000);
  timer = setInterval(tick, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
};

const stopFoodpandaWorker = () => {
  if (timer) clearInterval(timer);
  timer = null;
};

module.exports = { startFoodpandaWorker, stopFoodpandaWorker, tick };
