const FoodpandaOrder = require('../models/FoodpandaOrder');
const client = require('./middlewareClient');
const pos = require('./pos.service');
const { cancelOrder } = require('./cancel.service');
const config = require('../../../config');
const { acceptanceTimeFor, REJECT_REASONS, MIN_LEAD_MS } = require('../lib/orderType');
const { adjustStepsOf } = require('../lib/mapper');

/* What we tell Foodpanda about an order: accept, reject, prepared (food ready for their rider) and
   picked up (customer or our own rider took it). Each is queued on the order (pending) and sent at
   once; what fails for a passing reason is retried by the worker until its give-up time:
   - 409 with the order still WAITING_FOR_ACKNOWLEDGEMENT / ASSIGNED_TO_TRANSPORT: every 10 s (Foodpanda's advice)
   - 429, 5xx, timeouts: backing off up to a minute
   Anything else is final: the till is told and staff decide. One process only (like outletLock). */

const RETRY_409_STATES = ['ASSIGNED_TO_TRANSPORT', 'WAITING_FOR_ACKNOWLEDGEMENT'];
const inFlight = new Set();

const event = (type, detail = '') => ({
  $push: { events: { $each: [{ at: new Date(), type, detail: String(detail).slice(0, 300) }], $slice: -60 } },
});

const log = (fpo, msg) => console.log(`[foodpanda] ${fpo.outlet} #${fpo.posNo || fpo.posId} (${fpo.code}): ${msg}`);

const setPending = async (fpo, pending, type) => {
  await FoodpandaOrder.updateOne({ _id: fpo._id }, { $set: { pending }, ...event(type, pending?.by || '') });
};

const queue = (fpo, action, { url, body = null, by = '', giveUpMs }) => {
  const now = new Date();
  return setPending(
    fpo,
    { action, url, body, attempts: 0, firstAt: now, nextAt: now, giveUpAt: new Date(now.getTime() + giveUpMs), by: String(by || '').slice(0, 40) },
    `queue_${action}`
  );
};

const safeSetFp = async (fpo, fields) => {
  try {
    await pos.setFp(fpo.outlet, fpo.posId, fields);
  } catch (err) {
    log(fpo, `could not update the till's copy: ${err.message}`);
  }
};

const clearPending = (fpo, p, extra = {}, type = 'done', detail = '') =>
  FoodpandaOrder.updateOne(
    { _id: fpo._id, 'pending.firstAt': p.firstAt },
    { $set: { pending: null, ...extra }, ...event(type, detail) }
  );

const succeed = async (fpo, p) => {
  switch (p.action) {
    case 'accept': {
      const at = p.body?.acceptanceTime || '';
      await clearPending(fpo, p, { status: 'accepted', acceptanceTime: at, lastError: '' }, 'accepted', p.by);
      await safeSetFp(fpo, { st: 'accepted', at, err: undefined });
      log(fpo, `accepted (ready ${at})`);
      break;
    }
    case 'reject': {
      const reason = p.body?.reason || '';
      await clearPending(fpo, p, { status: 'rejected', rejectReason: reason, lastError: '' }, 'rejected', `${reason} ${p.by}`);
      try {
        await pos.voidOrder(fpo.outlet, fpo.posId, `Foodpanda rejected: ${reason}`, { st: 'rejected', why: reason });
      } catch (err) {
        log(fpo, `rejected on Foodpanda but the till void failed: ${err.message}`);
      }
      log(fpo, `rejected (${reason})`);
      break;
    }
    case 'prepared':
      await clearPending(fpo, p, { status: 'prepared', lastError: '' }, 'prepared', p.by);
      await safeSetFp(fpo, { st: 'prepared', err: undefined });
      log(fpo, 'marked prepared');
      break;
    case 'picked_up':
      await clearPending(fpo, p, { status: 'picked_up', lastError: '' }, 'picked_up', p.by);
      await safeSetFp(fpo, { st: 'picked_up', err: undefined });
      log(fpo, 'marked picked up');
      break;
    default:
      await clearPending(fpo, p);
  }
};

const ERR_TEXT = {
  accept: 'Foodpanda did not take the accept',
  reject: 'Foodpanda did not take the reject',
  prepared: 'Could not tell Foodpanda the food is ready',
  picked_up: 'Could not tell Foodpanda it was picked up',
};

const fail = async (fpo, p, detail) => {
  await clearPending(fpo, p, { lastError: detail }, `failed_${p.action}`, detail);
  const fields = { err: `${ERR_TEXT[p.action] || 'Foodpanda update failed'}: ${detail}`.slice(0, 160) };
  if (p.action === 'accept' || p.action === 'reject') fields.st = 'new';
  await safeSetFp(fpo, fields);
  log(fpo, `${p.action} failed for good: ${detail}`);
};

const backoffMs = (p, conflict) => (conflict ? 10000 : Math.min(60000, 5000 * 2 ** Math.min(p.attempts, 4)));

/** Sends the order's pending update once; reschedules or settles it. */
const processOne = async (id) => {
  const key = String(id);
  if (inFlight.has(key)) return;
  inFlight.add(key);
  try {
    const fpo = await FoodpandaOrder.findById(id);
    const p = fpo?.pending;
    if (!p || !p.action) return;

    if (fpo.status === 'cancelled' || (p.action === 'accept' && fpo.status !== 'new') || (p.action === 'reject' && fpo.status !== 'new')) {
      await clearPending(fpo, p, {}, 'dropped', `${p.action} with status ${fpo.status}`);
      return;
    }

    let out = null;
    let err = null;
    try {
      out = await client.call(p.url, p.action === 'prepared' ? undefined : p.body || undefined);
    } catch (e) {
      err = e;
    }

    if (out && out.status >= 200 && out.status < 300) {
      await succeed(fpo, p);
      return;
    }

    /* customer care cancelled it before we answered: Foodpanda says so in the 409 */
    if (out && out.status === 409 && String(out.body?.currentState || '').toUpperCase() === 'CANCELLED') {
      await clearPending(fpo, p, { lastError: '' }, `conflict_${p.action}`, 'order already CANCELLED on Foodpanda');
      try {
        await cancelOrder(fpo, { source: 'conflict' });
      } catch (e) {
        log(fpo, `cancelled on Foodpanda but the till void failed: ${e.message}`);
      }
      return;
    }

    const conflict = !!out && out.status === 409 && RETRY_409_STATES.includes(String(out.body?.currentState || ''));
    const retryable = err ? !!err.retryable : out.status === 429 || out.status >= 500 || (conflict && p.action === 'accept');
    const detail = err
      ? err.message
      : `HTTP ${out.status}${out.body ? ` ${JSON.stringify(out.body).slice(0, 200)}` : ''}`;
    const now = Date.now();

    if (retryable && now < new Date(p.giveUpAt).getTime()) {
      const nextAt = new Date(now + backoffMs(p, conflict));
      await FoodpandaOrder.updateOne(
        { _id: fpo._id, 'pending.firstAt': p.firstAt },
        { $set: { 'pending.nextAt': nextAt, 'pending.attempts': p.attempts + 1, lastError: detail }, ...event(`retry_${p.action}`, detail) }
      );
      if (p.attempts === 0) log(fpo, `${p.action} will be retried: ${detail}`);
      return;
    }
    await fail(fpo, p, detail);
  } finally {
    inFlight.delete(key);
  }
};

/** The worker: everything due. */
const processDue = async ({ limit = 25 } = {}) => {
  const due = await FoodpandaOrder.find({ 'pending.nextAt': { $lte: new Date() } })
    .sort({ 'pending.nextAt': 1 })
    .limit(limit)
    .select('_id')
    .lean();
  for (const row of due) {
    await processOne(row._id);
  }
  return due.length;
};

const viewOf = async (id) => {
  const f = await FoodpandaOrder.findById(id).select('status pending lastError').lean();
  if (!f) return { ok: false, error: 'not_found' };
  if (f.pending?.action === 'accept') return { ok: true, st: 'accepting', retrying: true, message: f.lastError || '' };
  if (f.pending?.action === 'reject') return { ok: true, st: 'rejecting', retrying: true, message: f.lastError || '' };
  return { ok: true, st: f.status, message: f.status === 'new' ? f.lastError || '' : '' };
};

const findFor = (outlet, posId) => FoodpandaOrder.findOne({ outlet, posId: Number(posId) });

/* ---- what the till asks for ---- */

const accept = async (outlet, posId, { minutes = null, adjust = null, by = '' } = {}) => {
  let fpo = await findFor(outlet, posId);
  if (!fpo) return { ok: false, error: 'not_found' };
  if (fpo.pending?.action === 'accept') return viewOf(fpo._id);
  if (fpo.status !== 'new') return { ok: false, error: 'status', st: fpo.status };

  /* the till chose to move the rider's time (-10, -5, +5, +10): Foodpanda must take that first */
  if (adjust != null && Number(adjust) !== 0) {
    const moved = await adjustPrep(outlet, posId, { minutes: adjust, by });
    if (!moved.ok) return moved;
    fpo = await findFor(outlet, posId);
  }

  const url = fpo.callbackUrls?.orderAcceptedUrl;
  if (!url) {
    /* Foodpanda sends no accept URL when the order needs none: accepted here only */
    await FoodpandaOrder.updateOne({ _id: fpo._id }, { $set: { status: 'accepted' }, ...event('accepted_local', by) });
    await safeSetFp(fpo, { st: 'accepted', err: undefined });
    return { ok: true, st: 'accepted' };
  }
  const order = fpo.pickupAt && fpo.raw?.delivery ? { ...fpo.raw, delivery: { ...fpo.raw.delivery, riderPickupTime: fpo.pickupAt } } : fpo.raw;
  const acceptanceTime = acceptanceTimeFor(order, { minutes: fpo.pickupAt ? null : minutes, defaultMinutes: config.foodpanda.prepMinutes });
  const expiry = fpo.expiryDate ? fpo.expiryDate.getTime() : 0;
  await queue(fpo, 'accept', {
    url,
    body: { status: 'order_accepted', acceptanceTime, remoteOrderId: fpo.remoteOrderId },
    by,
    giveUpMs: Math.max(5 * 60000, expiry - Date.now()),
  });
  await safeSetFp(fpo, { st: 'accepting', err: undefined });
  await processOne(fpo._id);
  return viewOf(fpo._id);
};

const reject = async (outlet, posId, { reason, message = '', by = '' } = {}) => {
  if (!REJECT_REASONS.includes(reason)) return { ok: false, error: 'reason' };
  const fpo = await findFor(outlet, posId);
  if (!fpo) return { ok: false, error: 'not_found' };
  if (fpo.pending?.action === 'reject') return viewOf(fpo._id);
  if (fpo.status !== 'new') return { ok: false, error: 'status', st: fpo.status };
  const url = fpo.callbackUrls?.orderRejectedUrl;
  if (!url) return { ok: false, error: 'no_url' };
  const body = { status: 'order_rejected', reason };
  const msg = String(message || '').trim().slice(0, 200);
  if (msg) body.message = msg;
  await queue(fpo, 'reject', { url, body, by, giveUpMs: 5 * 60000 });
  await safeSetFp(fpo, { st: 'rejecting', err: undefined });
  await processOne(fpo._id);
  return viewOf(fpo._id);
};

/* The kitchen marked the order served: Foodpanda's rider can take it (own delivery: "prepared"),
   or it has gone (customer pickup, our rider: "picked up"). Skipped when the order has no URL for it. */
const served = async (outlet, posId, { by = '' } = {}) => {
  const fpo = await findFor(outlet, posId);
  if (!fpo || fpo.status !== 'accepted' || fpo.pending) return { ok: false, error: 'status' };
  const urls = fpo.callbackUrls || {};
  if (fpo.type === 'own' && urls.orderPreparedUrl) {
    await queue(fpo, 'prepared', { url: urls.orderPreparedUrl, by, giveUpMs: 30 * 60000 });
  } else if ((fpo.type === 'pickup' || fpo.type === 'vendor') && urls.orderPickedUpUrl) {
    await queue(fpo, 'picked_up', { url: urls.orderPickedUpUrl, body: { status: 'order_picked_up' }, by, giveUpMs: 30 * 60000 });
  } else {
    return { ok: true, skipped: true };
  }
  await processOne(fpo._id);
  return viewOf(fpo._id);
};

/* ---- moving the rider's pickup time (Foodpanda rider orders only) ----
   Foodpanda sends the allowed steps (usually -10, -5, +5, +10) and the earliest and latest time.
   Only before we accept (Foodpanda's test case 6.1.1). Sent at once (not queued): the till waits
   for the answer, and nothing is accepted if Foodpanda refuses the time. */
const FP_REFUSAL = {
  PREPARATION_TIME_EXCEEDS_ALLOWED_MAX_TIME: 'later than Foodpanda allows',
  PREPARATION_TIME_BELOW_ALLOWED_MIN_TIME: 'too soon for Foodpanda to find a rider',
};

const answerText = (out) => {
  const code = String(out.body?.code || '');
  return (FP_REFUSAL[code] || `HTTP ${out.status}${code ? ` ${code}` : ''}${out.body?.message ? ` ${String(out.body.message).slice(0, 120)}` : ''}`).trim();
};

const adjustPrep = async (outlet, posId, { minutes, by = '' } = {}) => {
  const fpo = await findFor(outlet, posId);
  if (!fpo) return { ok: false, error: 'not_found' };
  if (fpo.type !== 'own') return { ok: false, error: 'not_rider' };
  if (fpo.status !== 'new' || fpo.pending) return { ok: false, error: 'status', st: fpo.status };
  const url = fpo.callbackUrls?.orderPreparationTimeAdjustmentUrl;
  if (!url) return { ok: false, error: 'no_url' };

  const info = fpo.raw?.preparationTimeAdjustmentInformation || {};
  const m = Math.round(Number(minutes));
  if (!adjustStepsOf(fpo.raw || {}).includes(m)) return { ok: false, error: 'minutes' };
  const base = Date.parse(fpo.pickupAt || fpo.raw?.delivery?.riderPickupTime || '');
  if (!Number.isFinite(base)) return { ok: false, error: 'no_time' };
  const at = base + m * 60000;
  const min = Date.parse(info.minPickUpTimestamp || info.minPickupTimestamp || '');
  const max = Date.parse(info.maxPickUpTimestamp || info.maxPickupTimestamp || '');
  if (at < Date.now() + MIN_LEAD_MS || (Number.isFinite(min) && at < min)) return { ok: false, error: 'too_early' };
  if (Number.isFinite(max) && at > max) return { ok: false, error: 'too_late' };

  const iso = new Date(at).toISOString();
  let out;
  try {
    out = await client.call(url, { expectedPickupAt: iso });
  } catch (err) {
    return { ok: false, error: 'foodpanda', message: err.message };
  }
  if (out.status < 200 || out.status >= 300) {
    await FoodpandaOrder.updateOne({ _id: fpo._id }, event('prep_refused', `${m} min: ${answerText(out)}`));
    return { ok: false, error: 'foodpanda', message: answerText(out) };
  }
  await FoodpandaOrder.updateOne({ _id: fpo._id }, { $set: { pickupAt: iso }, ...event('prep_adjusted', `${m > 0 ? '+' : ''}${m} min, rider at ${iso} ${by}`.trim()) });
  await safeSetFp(fpo, { ra: iso });
  log(fpo, `rider time moved ${m > 0 ? '+' : ''}${m} min to ${iso}`);
  return { ok: true, st: fpo.status, ra: iso };
};

/* ---- changing items after acceptance (an item ran out): fewer of a product, or none ----
   Foodpanda answers at once that it took the request (202), then calls our status endpoint with
   PRODUCT_ORDER_MODIFICATION_SUCCESSFUL (and the updated order, which the tills then show) or
   _FAILED. One change at a time; one left unanswered for 10 minutes no longer blocks the next. */
const MOD_STALE_MS = 10 * 60000;

const modify = async (outlet, posId, { changes = [], by = '' } = {}) => {
  const fpo = await findFor(outlet, posId);
  if (!fpo) return { ok: false, error: 'not_found' };
  if (!['accepted', 'prepared'].includes(fpo.status)) return { ok: false, error: 'status', st: fpo.status };
  if (fpo.modifying && Date.now() - new Date(fpo.modifying.at).getTime() < MOD_STALE_MS) return { ok: false, error: 'busy' };
  const url = fpo.callbackUrls?.orderProductModificationUrl;
  if (!url) return { ok: false, error: 'no_url' };

  const products = Array.isArray(fpo.raw?.products) ? fpo.raw.products : [];
  const list = [];
  for (const c of (Array.isArray(changes) ? changes : []).slice(0, 40)) {
    const p = products.find((x) => x && x.id != null && String(x.id) === String(c?.fpid));
    if (!p || list.some((x) => x.id === String(p.id))) return { ok: false, error: 'bad_request' };
    const have = Math.max(1, Math.round(Number(p.quantity)) || 1);
    const q = Math.round(Number(c.q));
    /* only fewer: Foodpanda does not let a vendor add */
    if (!Number.isFinite(q) || q < 0 || q >= have) return { ok: false, error: 'bad_request' };
    const remoteCode = String(p.remoteCode || '');
    list.push(
      q === 0
        ? { id: String(p.id), remoteCode, modification: { type: 'REMOVAL' } }
        : { id: String(p.id), remoteCode, quantity: String(q), modification: { type: 'CHANGE', properties: ['quantity'] } }
    );
  }
  if (!list.length) return { ok: false, error: 'bad_request' };
  if (list.filter((x) => x.modification.type === 'REMOVAL').length === products.length) return { ok: false, error: 'all_removed' };

  let out;
  try {
    out = await client.call(url, { modifications: { products: list } });
  } catch (err) {
    return { ok: false, error: 'foodpanda', message: err.message };
  }
  if (out.status < 200 || out.status >= 300) {
    await FoodpandaOrder.updateOne({ _id: fpo._id }, event('modify_refused', answerText(out)));
    return { ok: false, error: 'foodpanda', message: answerText(out) };
  }
  await FoodpandaOrder.updateOne(
    { _id: fpo._id },
    { $set: { modifying: { at: new Date(), by: String(by).slice(0, 40), products: list } }, ...event('modify_sent', `${list.length} line(s) ${by}`.trim()) }
  );
  await safeSetFp(fpo, { mod: 'sent', err: undefined });
  log(fpo, `item change sent (${list.length} line(s))`);
  return { ok: true, st: fpo.status, mod: 'sent' };
};

module.exports = { accept, reject, served, adjustPrep, modify, processOne, processDue, RETRY_409_STATES };
