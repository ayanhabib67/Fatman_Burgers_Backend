const FoodpandaOrder = require('../models/FoodpandaOrder');
const client = require('./middlewareClient');
const pos = require('./pos.service');
const config = require('../../../config');
const { acceptanceTimeFor, REJECT_REASONS } = require('../lib/orderType');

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

const accept = async (outlet, posId, { minutes = null, by = '' } = {}) => {
  const fpo = await findFor(outlet, posId);
  if (!fpo) return { ok: false, error: 'not_found' };
  if (fpo.pending?.action === 'accept') return viewOf(fpo._id);
  if (fpo.status !== 'new') return { ok: false, error: 'status', st: fpo.status };

  const url = fpo.callbackUrls?.orderAcceptedUrl;
  if (!url) {
    /* Foodpanda sends no accept URL when the order needs none: accepted here only */
    await FoodpandaOrder.updateOne({ _id: fpo._id }, { $set: { status: 'accepted' }, ...event('accepted_local', by) });
    await safeSetFp(fpo, { st: 'accepted', err: undefined });
    return { ok: true, st: 'accepted' };
  }
  const acceptanceTime = acceptanceTimeFor(fpo.raw, { minutes, defaultMinutes: config.foodpanda.prepMinutes });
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

module.exports = { accept, reject, served, processOne, processDue, RETRY_409_STATES };
