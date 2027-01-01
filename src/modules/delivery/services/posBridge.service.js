const Record = require('../../pos/models/Record');
const Setting = require('../../pos/models/Setting');
const WebOrder = require('../models/WebOrder');
const { applyChanges } = require('../../pos/services/apply.service');
const { withOutletLock } = require('../../../shared/utils/outletLock');
const { seqKey } = require('../../../shared/utils/outlet');
const { stampNow, entry, push, round2 } = require('./util');

/*
 * Where a website order meets the till's books. The POS order is an ordinary 'orders' record, so the kitchen's slips,
 * stock, sales, reports and the day close work on it as on any other. It has `web` (the website's reference), `fee`
 * (delivery, outside the tax) and via: 'web'.
 *
 *   accept()       writes the record, once
 *   changeOrder()  the server changes it (cash handed in, a transfer received)
 *   voidOrder()    the server voids it (a cancelled delivery)
 *   refuses()      what a till may not do to it, called by apply.service
 *   syncFromPos()  takes what the tills did to it back to the website order: served, changed, paid, voided
 */
const LABEL = 'Website';
const gone = (st) => ({ 'delivery.status': st, fix: null, gps: { state: '', at: null }, seenAt: null });

const write = (outlet, changes) => applyChanges({ changes, label: LABEL, role: 'owner', outlet, server: true });
const findRec = async (outlet, id) => (await Record.findOne({ outlet, kind: 'orders', id: String(id) }).lean())?.data || null;
const findVoid = async (outlet, id) => (await Record.findOne({ outlet, kind: 'voided', id: String(id) }).lean())?.data || null;

const takeNo = async (outlet) => {
  const row = await Setting.findOneAndUpdate({ key: seqKey(outlet) }, { $inc: { value: 1 } }, { upsert: true, returnDocument: 'after' }).lean();
  return Number(row.value);
};

const addressLine = (a) => [a.house, a.street, a.phaseLabel, a.landmark ? `near ${a.landmark}` : ''].filter(Boolean).join(', ');

const toRecord = (w, by) => {
  const cogs = w.lines.reduce((s, l) => s + l.k * l.q, 0);
  const o = {
    id: w.pos.id, no: w.pos.no, ...stampNow(w.pos.id), u: Date.now(),
    items: w.lines.map(({ key, choice, ...l }) => l),
    sub: w.food, discount: 0, discountPct: 0, total: w.total, cogs,
    tax: { rate: w.rate, sale: w.food, tax: w.tax },
    channel: LABEL, payment: 'Unpaid', payBy: w.method,
    customer: w.customer.name, phone: w.customer.phone,
    svc: w.service === 'delivery' ? 'Delivery' : 'Takeaway',
    via: 'web', web: { ref: w.ref, svc: w.service }, by: by.slice(0, 30),
  };
  if (w.fee) o.fee = w.fee;
  if (w.service === 'delivery') o.addr = addressLine(w.address).slice(0, 200);
  else if (w.note) o.note = w.note.slice(0, 160);
  return o;
};

/* inside the outlet lock; safe to run again after a crash half way: the id and number are kept from the first try */
const finishAccept = async (w, by) => {
  if (!(await findRec(w.outlet, w.pos.id)) && !(await findVoid(w.outlet, w.pos.id))) {
    const { rejected, skipped } = await write(w.outlet, { orders: [toRecord(w, by)] });
    /* never call an order confirmed that the POS does not have */
    if (rejected.length || skipped) throw new Error(`the POS refused website order ${w.ref}`);
  }
  return WebOrder.findOneAndUpdate(
    { _id: w._id, status: 'placed' },
    { $set: { status: 'confirmed', 'times.confirmed': new Date() }, $push: push(entry('confirmed', by)) },
    { returnDocument: 'after' }
  );
};

/** The restaurant takes the order: one POS order, however often or from how many tills it is pressed. */
const accept = (outlet, id, by) =>
  withOutletLock(outlet, async () => {
    let w = await WebOrder.findOne({ _id: id, outlet });
    if (!w) return { error: 'not_found' };
    if (w.status !== 'placed') return w.pos.id ? { order: w, already: true } : { error: w.status };
    if (!w.pos.id) {
      let posId = Date.now();
      while (await Record.exists({ outlet, kind: { $in: ['orders', 'voided'] }, id: String(posId) })) posId += 1;
      const no = await takeNo(outlet);
      w = await WebOrder.findOneAndUpdate({ _id: id, status: 'placed', 'pos.id': 0 }, { $set: { pos: { id: posId, no } } }, { returnDocument: 'after' });
      if (!w) return { error: 'changed' }; // it expired or was cancelled this very moment
    }
    return { order: await finishAccept(w, by) };
  });

/** Changes the POS order on the server. `edit` gets a copy; returning false leaves it. */
const changeOrder = (outlet, posId, edit) =>
  withOutletLock(outlet, async () => {
    const was = await findRec(outlet, posId);
    if (!was || (await findVoid(outlet, posId))) return null;
    const o = structuredClone(was);
    if (edit(o) === false) return was;
    o.u = Math.max(Date.now(), Number(was.u || 0) + 1);
    await write(outlet, { orders: [o] });
    return o;
  });

const markPaid = (outlet, posId, payment) =>
  changeOrder(outlet, posId, (o) => {
    if (o.payment !== 'Unpaid') return false; // already in: the second press changes nothing
    const t = stampNow();
    Object.assign(o, { payment, paidAt: t.time, paidDate: t.date, paidIso: t.iso });
    return true;
  });

const markCash = (outlet, posId) => markPaid(outlet, posId, 'Cash');
/* the tax on a transfer is the same as on cash, so the total the customer agreed to stands */
const markPrepaid = (outlet, posId) => markPaid(outlet, posId, 'Transfer');

const voidOrder = (outlet, posId, reason, by) =>
  withOutletLock(outlet, async () => {
    const o = await findRec(outlet, posId);
    if (!o || (await findVoid(outlet, posId))) return;
    const t = stampNow();
    await write(outlet, { voided: [{ ...o, voidedAt: t.time, voidedDate: t.date, voidedIso: t.iso, reason: String(reason).slice(0, 80), voidedBy: String(by).slice(0, 30), u: Date.now() }] });
  });

/* ---- what a till may not do ---- */
const paidWord = (d) => d?.payment || 'Unpaid';
const goods = (d) => JSON.stringify([(d.items || []).map((i) => [i.c || '', i.n, i.q, i.p]), Number(d.discount) || 0]);

/** '' when the till's change to a website order is fine. Called for 'orders' and 'voided' records, in the outlet lock. */
const refuses = async ({ outlet, kind, raw, current }) => {
  const id = String(raw.id);
  const was = kind === 'orders' ? current?.data : await findRec(outlet, id);
  if (!was?.web) return raw.web && !raw.adj && !raw.remake && !was ? 'web_only' : '';
  const w = await WebOrder.findOne({ outlet, 'pos.id': Number(raw.id) }).lean();
  if (!w) return '';
  const away = ['picked_up', 'on_way', 'arrived'].includes(w.delivery.status);

  if (kind === 'voided') return away || w.pay.state === 'collected' ? 'with_rider' : '';

  if (raw.web?.ref !== was.web.ref || Number(raw.fee || 0) !== Number(was.fee || 0) || raw.via !== was.via) return 'shape';
  const rate = Number(raw.tax?.rate) || 0;
  const sale = raw.items.reduce((s, i) => s + i.p * i.q, 0);
  const total = round2(sale - (Number(raw.discount) || 0) + round2((sale * rate) / 100) + Number(raw.fee || 0));
  if (Math.abs(total - raw.total) > 0.02) return 'total';

  if (goods(raw) !== goods(was) && (away || w.pay.state !== 'due' || w.status === 'completed')) return 'with_rider';
  if (w.service === 'pickup') return '';
  if (paidWord(raw) !== paidWord(was)) {
    /* the rider brings the cash, and it is counted when it is handed in (Delivery tab); Card and Transfer before that
       mean the customer has paid the shop already */
    if (!['Card', 'Transfer'].includes(raw.payment) || !['due', 'paid'].includes(w.pay.state) || w.status === 'completed') return 'rider_cash';
  }
  if (was.servedAt && !raw.servedAt && (away || w.status === 'completed')) return 'with_rider';
  return '';
};

/* ---- what the tills did, back onto the website order. Safe to run at any time, any number of times ---- */
const syncFromPos = async (w) => {
  if (!w?.pos?.id) return;
  const [o, v] = await Promise.all([findRec(w.outlet, w.pos.id), findVoid(w.outlet, w.pos.id)]);
  const set = (cond, $set, e, more = {}) =>
    WebOrder.updateOne({ _id: w._id, ...cond }, { $set, ...more, ...(e ? { $push: push(e) } : {}) });

  if (v) {
    const why = v.reason || 'Cancelled by the restaurant';
    await set(
      { status: { $in: WebOrder.OPEN } },
      { status: 'cancelled', reason: String(why).slice(0, 160), 'pay.state': 'void', 'times.done': new Date(), 'issue.open': false, ...gone('none') },
      entry('cancelled', v.voidedBy || 'Till', why),
      { $unset: { onRoad: 1 } }
    );
    await set({ status: 'completed', 'pay.state': { $ne: 'void' } }, { 'pay.state': 'void' }, entry('voided', v.voidedBy || 'Till', why));
    return;
  }
  if (!o) return;

  if (w.pay.state === 'due' && (o.total !== w.total || goods(o) !== goods({ items: w.lines, discount: w.discount }))) {
    await set(
      { 'pay.state': 'due' },
      { lines: o.items, food: o.sub, discount: o.discount || 0, rate: o.tax?.rate || 0, tax: o.tax?.tax || 0, total: o.total },
      goods(o) !== goods({ items: w.lines, discount: w.discount }) ? entry('changed', o.edits?.at(-1)?.by || 'Till', o.edits?.at(-1)?.why || '') : null
    );
  }
  if (o.payment !== 'Unpaid' && o.payment !== 'Credit') {
    if (w.service === 'pickup') {
      await set({ status: { $in: ['confirmed', 'preparing', 'ready'] } }, { status: 'completed', method: o.payment, 'pay.state': 'paid', 'pay.amount': Math.round(o.total), 'times.done': new Date() }, entry('completed', o.by || 'Till'));
    } else if (o.payment !== 'Cash') {
      await set({ 'pay.state': 'due' }, { method: o.payment, 'pay.state': 'paid', 'pay.amount': Math.round(o.total) }, entry('prepaid', 'Till', o.payment));
    }
  }
  if (o.servedAt) {
    await set({ status: { $in: ['confirmed', 'preparing'] } }, { status: 'ready', 'times.ready': new Date(o.servedAt) }, entry('ready', o.servedBy || 'Kitchen'));
  } else {
    await set({ status: 'ready', 'delivery.status': { $in: ['none', 'assigned', 'accepted'] } }, { status: 'preparing', 'times.ready': null }, entry('back_to_kitchen', 'Kitchen'));
  }
};
const syncById = async (outlet, posId) => syncFromPos(await WebOrder.findOne({ outlet, 'pos.id': Number(posId) }));

/** The kitchen has the slip in hand: it is being made. */
const kitchenStarted = (outlet, posId, by = 'Kitchen') =>
  WebOrder.updateOne({ outlet, 'pos.id': Number(posId), status: 'confirmed' }, { $set: { status: 'preparing', 'times.preparing': new Date() }, $push: push(entry('preparing', by)) });

module.exports = { accept, finishAccept, changeOrder, markCash, markPrepaid, voidOrder, refuses, syncFromPos, syncById, kitchenStarted, gone };
