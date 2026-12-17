const FoodpandaOrder = require('../models/FoodpandaOrder');
const Setting = require('../../pos/models/Setting');
const pos = require('./pos.service');
const actions = require('./actions.service');
const { cancelOrder } = require('./cancel.service');
const config = require('../../../config');
const { buildPosOrder } = require('../lib/mapper');
const { orderTypeOf } = require('../lib/orderType');
const { outletFor, sameRemoteId } = require('../lib/vendors');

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

/* Foodpanda took an item change: the till's order now matches their updated order. Staff notes and
   the order's place on the tills (number, time, status) stay as they are. */
const MOD_FIELDS = ['items', 'sub', 'discount', 'total', 'cogs'];
const FP_MONEY = ['gt', 'tn', 'vt', 'fee', 'cfc', 'pr', 'disc', 'dv', 'dp', 'd3', 'miss'];

/* "OG Smash Double 2→1, Mint Margarita off": what the kitchen reads on the change */
const whatChanged = (before = [], after = []) => {
  const count = (list) => {
    const m = new Map();
    list.forEach((it) => m.set(it.n, (m.get(it.n) || 0) + (Number(it.q) || 0)));
    return m;
  };
  const a = count(before);
  const b = count(after);
  const bits = [];
  a.forEach((q, n) => {
    const now = b.get(n) || 0;
    if (!now) bits.push(`${n} off`);
    else if (now !== q) bits.push(`${n} ${q}→${now}`);
  });
  b.forEach((q, n) => {
    if (!a.has(n)) bits.push(`${n} +${q}`);
  });
  return bits.join(', ').slice(0, 100) || 'items changed';
};

const applyModified = async (fpo, updated) => {
  if (!updated || typeof updated !== 'object' || !Array.isArray(updated.products) || !updated.products.length) {
    throw new Error('updatedOrder missing');
  }
  const [menu, accountId] = await Promise.all([pos.menuFor(fpo.outlet), pos.accountIdFor(fpo.outlet)]);
  const { record, missing } = buildPosOrder(updated, {
    posId: fpo.posId,
    no: fpo.posNo,
    now: new Date(fpo.createdAt || Date.now()).getTime(),
    menu,
    accountId,
    cfg: config.foodpanda,
  });
  let wasTotal = 0;
  let wasItems = [];
  await pos.patchOrder(fpo.outlet, fpo.posId, (data) => {
    wasTotal = data.total;
    wasItems = Array.isArray(data.items) ? data.items : [];
    MOD_FIELDS.forEach((k) => {
      data[k] = record[k];
    });
    if (record.tax) data.tax = record.tax;
    else delete data.tax;
    const fp = { ...(data.fp || {}) };
    FP_MONEY.forEach((k) => {
      if (record.fp[k] === undefined) delete fp[k];
      else fp[k] = record.fp[k];
    });
    delete fp.mod;
    delete fp.err;
    data.fp = fp;
    /* the kitchen's change slip and card say why and what (the till's own edit entry shape) */
    data.edits = (Array.isArray(data.edits) ? data.edits : [])
      .concat([{ at: Date.now(), by: 'Foodpanda', why: 'Foodpanda: items changed', was: Number(wasTotal) || 0, now: record.total, d: whatChanged(wasItems, record.items) }])
      .slice(-20);
    return data;
  });
  await FoodpandaOrder.updateOne(
    { _id: fpo._id },
    {
      $set: { raw: updated, rawOriginal: fpo.rawOriginal || fpo.raw, modifying: null, missingItems: missing },
      ...event('modified', `${updated.products.length} product line(s)`),
    }
  );
  console.log(`[foodpanda] ${fpo.outlet} #${fpo.posNo} (${fpo.code}) items changed on Foodpanda's side`);
};

/** Update Order Status (Foodpanda -> us). Returns false when the order is unknown (404). */
const statusUpdate = async (remoteId, remoteOrderId, body = {}) => {
  const found = await FoodpandaOrder.findOne({ remoteOrderId: String(remoteOrderId) });
  const fpo = found && sameRemoteId(found.remoteId, remoteId) ? found : null;
  if (!fpo) return false;
  const status = String(body.status || '').toUpperCase();
  const message = String(body.message || '').slice(0, 200);
  await FoodpandaOrder.updateOne({ _id: fpo._id }, event(`fp_${status || 'UNKNOWN'}`, message));

  switch (status) {
    case 'ORDER_CANCELLED': {
      /* a repeat of this call is safe */
      try {
        await cancelOrder(fpo, { source: 'foodpanda', message });
      } catch (err) {
        console.error(`[foodpanda] ${fpo.code} cancelled but the till void failed: ${err.message}`);
        throw err; /* 500: Foodpanda sends it again */
      }
      break;
    }
    case 'PRODUCT_ORDER_MODIFICATION_SUCCESSFUL':
      await applyModified(fpo, body.updatedOrder); /* a failure answers 500: Foodpanda sends it again */
      break;
    case 'PRODUCT_ORDER_MODIFICATION_FAILED':
      await FoodpandaOrder.updateOne({ _id: fpo._id }, { $set: { modifying: null, lastError: `item change refused: ${message}` } });
      await pos.setFp(fpo.outlet, fpo.posId, { mod: undefined, err: `Foodpanda refused the item change: ${message || 'no reason given'}`.slice(0, 160) });
      break;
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
      /* anything new: kept in the order's events */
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
