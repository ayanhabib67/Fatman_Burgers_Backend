const FoodpandaOrder = require('../models/FoodpandaOrder');
const client = require('./middlewareClient');
const { cancelOrder } = require('./cancel.service');
const { vendors } = require('../lib/vendors');
const config = require('../../../config');

/* Orders that die on Foodpanda's side without a word to us, cleared off the tills by the worker:
   - not answered by Foodpanda's expiry time: they cancel it (the "10 minute auto cancellation")
   - cancelled by customer care before we answered: Foodpanda does not call our cancellation
     endpoint for those, so once a minute we look at their list of cancelled orders (needs the
     chain code) and void any of ours still open. */

const SWEEP_EVERY_MS = 60000;
const SWEEP_HOURS = 3;
let lastSweepAt = 0;
let lastSweepError = '';

/** Cancels orders still waiting for an answer past Foodpanda's expiry (plus a grace). */
const expireUnanswered = async ({ now = Date.now(), limit = 20 } = {}) => {
  const cut = new Date(now - config.foodpanda.expiryGraceMs);
  const rows = await FoodpandaOrder.find({ status: 'new', pending: null, expiryDate: { $ne: null, $lt: cut } })
    .sort({ expiryDate: 1 })
    .limit(limit);
  let done = 0;
  for (const fpo of rows) {
    try {
      await cancelOrder(fpo, { source: 'expired' });
      done += 1;
    } catch (err) {
      console.error(`[foodpanda] could not clear expired order ${fpo.code}: ${err.message}`);
    }
  }
  return done;
};

/* Foodpanda's list may give the full token or only its last part (their samples show both) */
const tokenMatches = (token, id) => {
  const t = String(token || '');
  const i = String(id || '');
  if (!t || i.length < 8) return false;
  return t === i || t.endsWith(i) || i.endsWith(t);
};

/** Voids our open orders that appear on Foodpanda's cancelled list. Returns how many. */
const sweepCancelled = async ({ now = Date.now(), force = false } = {}) => {
  if (!config.foodpanda.chainCode) return 0;
  if (!force && now - lastSweepAt < SWEEP_EVERY_MS) return 0;
  lastSweepAt = now;
  let done = 0;
  for (const { remoteId, outlet } of vendors()) {
    const open = await FoodpandaOrder.find({
      outlet,
      status: { $in: ['new', 'accepted', 'prepared'] },
      createdAt: { $gte: new Date(now - SWEEP_HOURS * 3600000) },
    });
    if (!open.length) continue;
    let res;
    try {
      res = await client.orderIds({ status: 'cancelled', remoteId, hours: SWEEP_HOURS });
    } catch (err) {
      res = { status: 0, body: { message: err.message }, ids: [] };
    }
    if (res.status !== 200) {
      const msg = `cancelled-orders list for ${remoteId}: HTTP ${res.status} ${JSON.stringify(res.body || {}).slice(0, 160)}`;
      if (msg !== lastSweepError) console.warn(`[foodpanda] ${msg}`);
      lastSweepError = msg;
      continue;
    }
    lastSweepError = '';
    for (const fpo of open) {
      if (!res.ids.some((id) => tokenMatches(fpo.token, id))) continue;
      try {
        await cancelOrder(fpo, { source: 'swept' });
        done += 1;
      } catch (err) {
        console.error(`[foodpanda] ${fpo.code} is cancelled on Foodpanda but the till void failed: ${err.message}`);
      }
    }
  }
  return done;
};

const resetSweepClock = () => {
  lastSweepAt = 0;
  lastSweepError = '';
};

module.exports = { expireUnanswered, sweepCancelled, tokenMatches, resetSweepClock };
