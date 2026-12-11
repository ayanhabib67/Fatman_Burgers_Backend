const FoodpandaOrder = require('../models/FoodpandaOrder');
const Setting = require('../../pos/models/Setting');
const pos = require('./pos.service');
const actions = require('./actions.service');
const config = require('../../../config');
const { buildPosOrder } = require('../lib/mapper');
const { orderTypeOf } = require('../lib/orderType');

/* What Foodpanda calls on our side (the "plugin API"):
   - a new order (dispatch): check it, keep it, answer within seconds with our remoteOrderId;
     the order reaches the tills on their next sync (~8 s), where staff accept or reject it
   - a status update for an order we have (cancelled, picked up, rider arrived, ...)
   - the vendor's availability (open / closed) */

class PluginError extends Error {
  constructor(status, message, reason = null) {
    super(message);
    this.status = status;
    this.reason = reason;
  }
}

const event = (type, detail = '') => ({
  $push: { events: { $each: [{ at: new Date(), type, detail: String(detail).slice(0, 300) }], $slice: -60 } },
});

const outletFor = (remoteId) => {
  const id = String(remoteId || '').trim().toLowerCase();
  return config.foodpanda.outlets.includes(id) ? id : null;
};

const checkOrder = (order) => {
  if (!order || typeof order !== 'object' || Array.isArray(order)) return 'body is not an order';
  if (typeof order.token !== 'string' || !order.token.trim() || order.token.length > 200) return 'token missing';
  if (!Array.isArray(order.products) || !order.products.length) return 'no products';
  if (order.products.length > 80) return 'too many products';
  if (typeof order.expeditionType !== 'string') return 'expeditionType missing';
  return '';
};

const ack = (fpo) => ({ remoteResponse: { remoteOrderId: fpo.remoteOrderId } });

/** Puts the order on the tills. Safe to call again: does nothing once written. */
const writeToPos = async (fpo) => {
  if (fpo.posWritten) return true;
  /* cancelled or rejected before it ever reached the tills: nothing to cook */
  if (['cancelled', 'rejected'].includes(fpo.status)) return true;
  try {
    const [menu, accountId] = await Promise.all([pos.menuFor(fpo.outlet), pos.accountIdFor(fpo.outlet)]);
    const posNo = fpo.posNo || (await pos.nextNo(fpo.outlet));
    if (!fpo.posNo) await FoodpandaOrder.updateOne({ _id: fpo._id }, { $set: { posNo } });
    const { record, missing } = buildPosOrder(fpo.raw, {
      posId: fpo.posId,
      no: posNo,
      now: new Date(fpo.createdAt || Date.now()).getTime(),
      menu,
      accountId,
      cfg: config.foodpanda,
    });
    await pos.insertOrder(fpo.outlet, record);
    await FoodpandaOrder.updateOne(
      { _id: fpo._id },
      { $set: { posWritten: true, posError: '', missingItems: missing }, ...event('on_tills', `#${posNo}`) }
    );
    Object.assign(fpo, { posWritten: true, posNo, missingItems: missing });
    console.log(`[foodpanda] ${fpo.outlet} #${posNo} (${fpo.code}) on the tills${missing ? `, ${missing} item(s) not on the POS menu` : ''}`);
    return true;
  } catch (err) {
    await FoodpandaOrder.updateOne({ _id: fpo._id }, { $set: { posError: String(err.message).slice(0, 300) }, ...event('pos_error', err.message) });
    console.error(`[foodpanda] ${fpo.outlet} order ${fpo.code} kept but not on the tills yet: ${err.message}`);
    return false;
  }
};

/**
 * Dispatch Order. Returns the acknowledge body; throws PluginError for a 400.
 * The same token again (Foodpanda retries) answers with the same remoteOrderId.
 */
const dispatch = async (remoteId, order) => {
  const outlet = outletFor(remoteId);
  if (!outlet) throw new PluginError(400, `unknown remoteId ${String(remoteId).slice(0, 40)}`, 'MENU_ACCOUNT_SETTINGS');
  const problem = checkOrder(order);
  if (problem) throw new PluginError(400, problem, 'TECHNICAL_PROBLEM');

  const token = order.token.trim();
  const seen = await FoodpandaOrder.findOne({ token });
  if (seen) {
    if (!seen.posWritten) await writeToPos(seen);
    return ack(seen);
  }

  const posId = await pos.freePosId(outlet);
  let fpo;
  try {
    fpo = await FoodpandaOrder.create({
      token,
      code: String(order.code || '').slice(0, 40),
      shortCode: String(order.shortCode || '').slice(0, 20),
      remoteId: String(remoteId),
      outlet,
      remoteOrderId: String(posId),
      posId,
      type: orderTypeOf(order),
      test: !!order.test,
      preOrder: !!order.preOrder,
      expiryDate: Number.isFinite(Date.parse(order.expiryDate)) ? new Date(order.expiryDate) : null,
      callbackUrls: order.callbackUrls && typeof order.callbackUrls === 'object' ? order.callbackUrls : {},
      raw: order,
      events: [{ type: 'dispatched', detail: `${orderTypeOf(order)}${order.test ? ' test' : ''}` }],
    });
  } catch (err) {
    if (err?.code === 11000) {
      const again = await FoodpandaOrder.findOne({ token });
      if (again) return ack(again);
    }
    throw err;
  }

  await writeToPos(fpo);
  if (config.foodpanda.autoAccept) {
    actions.accept(outlet, posId, { by: 'auto' }).catch((err) => console.error('[foodpanda] auto-accept failed:', err.message));
  }
  return ack(fpo);
};

/** Update Order Status (Foodpanda -> us). Returns false when the order is unknown (404). */
const statusUpdate = async (remoteId, remoteOrderId, body = {}) => {
  const fpo = await FoodpandaOrder.findOne({ remoteId: String(remoteId), remoteOrderId: String(remoteOrderId) });
  if (!fpo) return false;
  const status = String(body.status || '').toUpperCase();
  const message = String(body.message || '').slice(0, 200);
  await FoodpandaOrder.updateOne({ _id: fpo._id }, event(`fp_${status || 'UNKNOWN'}`, message));

  switch (status) {
    case 'ORDER_CANCELLED': {
      if (fpo.status !== 'cancelled') {
        await FoodpandaOrder.updateOne({ _id: fpo._id }, { $set: { status: 'cancelled', pending: null } });
        console.log(`[foodpanda] ${fpo.outlet} #${fpo.posNo} (${fpo.code}) cancelled by Foodpanda`);
      }
      /* voidOrder does nothing for an order already voided, so a repeat of this call is safe */
      try {
        await pos.voidOrder(fpo.outlet, fpo.posId, `Foodpanda cancelled${message ? `: ${message}` : ''}`, { st: 'cancelled' });
      } catch (err) {
        console.error(`[foodpanda] ${fpo.code} cancelled but the till void failed: ${err.message}`);
        throw err; /* 500: Foodpanda sends it again */
      }
      break;
    }
    case 'ORDER_PICKED_UP':
      if (fpo.status !== 'cancelled') {
        await FoodpandaOrder.updateOne({ _id: fpo._id }, { $set: { status: 'picked_up' } });
        await pos.setFp(fpo.outlet, fpo.posId, { st: 'picked_up', rider: undefined, wait: undefined });
      }
      break;
    case 'COURIER_ARRIVED_AT_VENDOR':
      await pos.setFp(fpo.outlet, fpo.posId, { rider: 'here' });
      break;
    case 'SHOW_RIDER_WAITING_WARNING':
      await pos.setFp(fpo.outlet, fpo.posId, { wait: String(body.riderWaitingWarnings?.waitingStartsAt || body.occurredAt || new Date().toISOString()).slice(0, 40) });
      break;
    case 'HIDE_RIDER_WAITING_WARNING':
      await pos.setFp(fpo.outlet, fpo.posId, { wait: undefined });
      break;
    default:
      /* product modification results and anything new: kept in the order's events */
      break;
  }
  return true;
};

/** Update Vendor Availability (Foodpanda -> us): kept per outlet, older notifications ignored. */
const availability = async (remoteId, body = {}) => {
  const outlet = outletFor(remoteId);
  if (!outlet) return false;
  const ts = Date.parse(body.timestamp);
  if (!Number.isFinite(ts)) return true;
  const key = `fp_availability:${outlet}`;
  const closures = Array.isArray(body.closures) ? body.closures.slice(0, 20) : [];
  await Setting.updateOne(
    { key, $or: [{ 'value.ts': { $lt: ts } }, { 'value.ts': { $exists: false } }] },
    { $set: { value: { ts, timestamp: body.timestamp, closures } } },
    { upsert: false }
  );
  await Setting.updateOne({ key }, { $setOnInsert: { value: { ts, timestamp: body.timestamp, closures } } }, { upsert: true });
  return true;
};

/** Orders kept but not yet on the tills (a write that failed): the worker tries again. */
const retryUnwritten = async ({ limit = 10 } = {}) => {
  const rows = await FoodpandaOrder.find({
    posWritten: false,
    status: { $nin: ['cancelled', 'rejected'] },
    createdAt: { $gte: new Date(Date.now() - 24 * 3600000) },
  })
    .sort({ createdAt: 1 })
    .limit(limit);
  for (const fpo of rows) await writeToPos(fpo);
  return rows.length;
};

module.exports = { dispatch, statusUpdate, availability, retryUnwritten, writeToPos, PluginError, outletFor };
