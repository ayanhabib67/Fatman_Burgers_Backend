const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const config = require('../../../config');
const WebOrder = require('../models/WebOrder');
const Rider = require('../models/Rider');
const setup = require('./setup.service');
const menu = require('./menu.service');
const bridge = require('./posBridge.service');
const riders = require('./rider.service');
const { stageOf } = require('./checkout.service');
const { clean, mobile, entry, push } = require('./util');
const { findActiveDevice } = require('../../pos/services/auth.service');

/* The till's Delivery tab and the owner's: website orders coming in, riders, and the cash they bring back.
   Reached as rpc pos_dlv_*, with the till's own sign-in. */
const AWAY = ['picked_up', 'on_way', 'arrived'];
const LOST_MS = 120000;

const staffOf = async (token) => {
  const device = await findActiveDevice(token);
  if (!device) return { error: 'auth' };
  if (!['barista', 'owner'].includes(device.role)) return { error: 'not_allowed' };
  const side = device.role === 'owner' ? 'pos.delivery' : 'counter.delivery';
  const may = (action) => device.can(action ? `${side}.${action}` : side);
  if (!may()) return { error: 'not_allowed' };
  return { outlet: device.outlet, owner: device.role === 'owner', may, by: clean(device.staffName || device.rights?.name || device.label, 40) };
};

/* what needs a person's eye on an order, worst first */
const alertsOf = (w, now) => {
  const out = [];
  const old = (t, ms) => t && now - new Date(t).getTime() > ms;
  const st = w.delivery.status;
  if (w.status === 'placed' && old(w.createdAt, 120000)) out.push({ k: 'waiting', t: 'Waiting to be accepted' });
  if (w.issue?.open) out.push({ k: 'issue', t: `Rider reports: ${w.issue.kind.replace('_', ' ')}${w.issue.note ? `. ${w.issue.note}` : ''}` });
  if (st === 'failed') out.push({ k: 'failed', t: `Not delivered: ${w.reason}` });
  if (w.service === 'delivery' && ['confirmed', 'preparing', 'ready'].includes(w.status)) {
    const last = w.log.at(-1);
    if (st === 'none' && last?.what === 'declined') out.push({ k: 'declined', t: `${last.by} declined: ${last.why}` });
    if (st === 'none' && w.status === 'ready') out.push({ k: 'no_rider', t: 'Ready, and no rider yet' });
    if (st === 'assigned' && old(w.delivery.since, 180000)) out.push({ k: 'no_answer', t: `${w.delivery.riderName} has not accepted yet` });
  }
  if (['on_way', 'arrived'].includes(st)) {
    if (w.gps?.state === 'denied') out.push({ k: 'gps', t: "Location is switched off on the rider's phone" });
    else if (w.gps?.state === 'signed_out') out.push({ k: 'gps', t: 'The rider signed out during the trip' });
    else if (w.gps?.state === 'unavailable') out.push({ k: 'gps', t: "The rider's phone cannot find its location" });
    else if (old(w.fix?.at || w.times?.onWay, LOST_MS)) out.push({ k: 'gps', t: 'No location from the rider for over 2 minutes' });
  }
  return out;
};

const row = (w, now) => ({
  id: String(w._id), ref: w.ref, no: w.pos.no, posId: w.pos.id, service: w.service, status: w.status, stage: stageOf(w), at: w.createdAt.getTime(), acceptBy: w.acceptBy.getTime(),
  name: w.customer.name, phone: w.customer.phone, address: w.address || null, pin: w.pin, km: w.distKm, note: w.note,
  lines: w.lines.map((l) => ({ n: l.n, q: l.q, p: l.p, parts: l.parts, mods: (l.mods || []).map((m) => m.n), note: l.note || '' })),
  food: w.food, rate: w.rate, tax: w.tax, discount: w.discount, fee: w.fee, total: w.total, method: w.method, pay: w.pay, reason: w.reason,
  delivery: { ...w.delivery, since: w.delivery.since?.getTime() || 0 },
  fix: w.fix ? { ...w.fix, at: w.fix.at.getTime(), age: now - w.fix.at.getTime() } : null,
  gps: w.gps?.state || '', phoneAge: w.seenAt ? now - w.seenAt.getTime() : null,
  issue: w.issue?.open ? w.issue : null, alerts: alertsOf(w, now),
  log: w.log.map((e) => ({ ...e, at: new Date(e.at).getTime() })),
  doneAt: w.times?.done ? new Date(w.times.done).getTime() : 0,
});

const queue = async (s, p) => {
  /* a page that can accept is what keeps the shop open to the website */
  if (p.watch === true && s.may('accept')) await setup.tillSeen(s.outlet);
  const now = Date.now();
  const cfg = await setup.getSetup(s.outlet);
  const [open, done, cash, people] = await Promise.all([
    WebOrder.find({ outlet: s.outlet, status: { $in: WebOrder.OPEN } }).sort({ createdAt: 1 }).limit(200).lean(),
    WebOrder.find({ outlet: s.outlet, status: { $nin: WebOrder.OPEN }, updatedAt: { $gt: new Date(now - 20 * 3600000) } }).sort({ updatedAt: -1 }).limit(60).lean(),
    WebOrder.find({ outlet: s.outlet, 'pay.state': 'collected' }).sort({ 'pay.at': 1 }).limit(200).lean(),
    Rider.find({ outlet: s.outlet }).sort({ name: 1 }).lean(),
  ]);
  const jobs = (id) => open.filter((w) => w.delivery.rider === id && riders.LIVE.includes(w.delivery.status));
  return {
    orders: open.map((w) => row(w, now)),
    done: done.map((w) => row(w, now)),
    cash: cash.map((w) => ({ id: String(w._id), ref: w.ref, no: w.pos.no, rider: w.pay.rider, riderName: w.pay.riderName, amount: w.pay.amount, at: w.pay.at.getTime(), done: w.status === 'completed' })),
    riders: people.map((r) => ({
      id: String(r._id), name: r.name, phone: r.phone, active: r.active, duty: r.active && r.duty, seen: r.seenAt?.getTime() || 0,
      jobs: jobs(String(r._id)).length, away: jobs(String(r._id)).some((w) => ['on_way', 'arrived'].includes(w.delivery.status)),
    })),
    shop: { open: cfg.open, why: await setup.closedWhy(s.outlet, cfg), missing: setup.missing(cfg), branch: cfg.branch, area: cfg.area, acceptMins: cfg.acceptMins },
    mapsKey: config.googleMapsKey,
    mapbox: config.mapboxToken,
    may: Object.fromEntries(['accept', 'dispatch', 'cash', 'riders', 'setup'].map((a) => [a, s.may(a) && (s.owner || !['riders', 'setup'].includes(a))])),
    now,
  };
};

const NOT = { not_found: 'This order is not there any more', changed: 'This order changed a moment ago. Look again.', expired: 'This order waited too long and has expired', cancelled: 'The customer cancelled this order', rejected: 'This order was already rejected' };
const no = (error, message) => ({ error, message: message || NOT[error] || '' });
const okId = (id) => mongoose.isValidObjectId(id);

const accept = async (s, p) => {
  if (!okId(p.id)) return no('not_found');
  const r = await bridge.accept(s.outlet, p.id, s.by);
  if (r.error) return no(r.error);
  return { no: r.order.pos.no, posId: r.order.pos.id, already: Boolean(r.already) };
};

const reject = async (s, p) => {
  const why = clean(p.why, 160);
  if (!why) return no('why', 'Say why, the customer reads it');
  const w = okId(p.id) && (await WebOrder.findOneAndUpdate(
    { _id: p.id, outlet: s.outlet, status: 'placed', 'pos.id': 0 },
    { $set: { status: 'rejected', reason: why, 'pay.state': 'void', 'times.done': new Date() }, $push: push(entry('rejected', s.by, why)) }
  ));
  return w ? {} : no('changed');
};

/** Food being made, or ready. The kitchen's Served button and its slip do the same. */
const kitchen = async (s, p) => {
  const w = okId(p.id) && (await WebOrder.findOne({ _id: p.id, outlet: s.outlet, status: { $in: ['confirmed', 'preparing'] } }).lean());
  if (!w) return no('changed');
  if (p.to === 'preparing') await bridge.kitchenStarted(s.outlet, w.pos.id, s.by);
  else {
    await bridge.changeOrder(s.outlet, w.pos.id, (o) => {
      if (o.servedAt) return false;
      o.servedAt = Date.now();
      o.servedBy = s.by.slice(0, 30);
      return true;
    });
    await bridge.syncById(s.outlet, w.pos.id);
  }
  return {};
};

/**
 * Gives an order to a rider, or to another one. `trip` is the trip number the dispatcher saw: when two people assign at
 * once the second is told to look again. Food already with a rider changes hands only with handover and a reason.
 */
const assign = async (s, p) => {
  const w = okId(p.id) && (await WebOrder.findOne({ _id: p.id, outlet: s.outlet }).lean());
  if (!w) return no('not_found');
  if (w.service !== 'delivery' || !['confirmed', 'preparing', 'ready'].includes(w.status)) return no('changed');
  if (w.pay.state === 'collected') return no('cash', 'The rider has taken the cash for it already');
  const why = clean(p.why, 160);
  const away = AWAY.includes(w.delivery.status);
  if (away && (p.handover !== true || !why)) return no('handover', `${w.delivery.riderName} has the food. Say why it changes hands.`);
  const r = okId(p.rider) && (await Rider.findOne({ _id: p.rider, outlet: s.outlet, active: true }).lean());
  if (!r) return no('rider', 'That rider is not on the list');
  if (!r.duty) return no('off_duty', `${r.name} is off duty`);
  if (String(r._id) === w.delivery.rider && riders.LIVE.includes(w.delivery.status)) return no('same', `${r.name} has it already`);
  const done = await WebOrder.findOneAndUpdate(
    { _id: w._id, status: { $in: ['confirmed', 'preparing', 'ready'] }, 'delivery.trip': p.trip, 'delivery.status': w.delivery.status, 'pay.state': { $in: ['due', 'paid'] } },
    {
      $set: { ...gone_('assigned'), 'delivery.rider': String(r._id), 'delivery.riderName': r.name, 'delivery.trip': w.delivery.trip + 1, 'delivery.since': new Date(), 'issue.open': false, reason: '' },
      $unset: { onRoad: 1 },
      $push: push(entry(w.delivery.rider && w.delivery.status !== 'none' ? 'reassigned' : 'assigned', s.by, [r.name, why].filter(Boolean).join(': '))),
    }
  );
  return done ? {} : no('changed');
};
const gone_ = bridge.gone;

/** Takes the order off its rider, who has not picked it up yet. */
const unassign = async (s, p) => {
  const done = okId(p.id) && (await WebOrder.findOneAndUpdate(
    { _id: p.id, outlet: s.outlet, 'delivery.trip': p.trip, 'delivery.status': { $in: ['assigned', 'accepted'] } },
    { $set: { ...gone_('none'), 'delivery.rider': '', 'delivery.riderName': '', 'issue.open': false }, $push: push(entry('unassigned', s.by, clean(p.why, 160))) }
  ));
  return done ? {} : no('changed');
};

/** What a dispatcher does about a trip: settle an issue, call it failed, or finish it for a rider whose phone died. */
const resolve = async (s, p) => {
  const w = okId(p.id) && (await WebOrder.findOne({ _id: p.id, outlet: s.outlet, 'delivery.trip': p.trip }).lean());
  if (!w) return no('changed');
  const why = clean(p.why, 160);
  const same = { _id: w._id, 'delivery.trip': p.trip, 'delivery.status': w.delivery.status, 'pay.state': w.pay.state, status: 'ready' };
  let done = null;
  if (p.how === 'carry_on') {
    done = await WebOrder.findOneAndUpdate({ _id: w._id, 'issue.open': true }, { $set: { 'issue.open': false }, $push: push(entry('issue_closed', s.by, why)) });
  } else if (!why) {
    return no('why', 'Say what happened');
  } else if (p.how === 'failed') {
    if (!AWAY.includes(w.delivery.status)) return no('changed');
    if (w.pay.state === 'collected') return no('cash', 'The rider has taken the cash for it already');
    done = await WebOrder.findOneAndUpdate(same, { $set: { ...gone_('failed'), reason: why, 'issue.open': false, 'delivery.since': new Date() }, $unset: { onRoad: 1 }, $push: push(entry('failed', s.by, why)) });
  } else if (p.how === 'delivered') {
    if (!AWAY.includes(w.delivery.status)) return no('changed');
    const now = new Date();
    const $set = { ...gone_('delivered'), status: 'completed', 'issue.open': false, 'delivery.since': now, 'times.done': now, tokenUntil: new Date(Date.now() + 6 * 3600000) };
    if (w.pay.state === 'due') {
      if (p.cash !== true) return no('cash', 'Did the rider take the cash? Without it the order is not finished.');
      $set.pay = { state: 'collected', amount: Math.round(w.total), rider: w.delivery.rider, riderName: w.delivery.riderName, at: now, handedAt: null, handedBy: '' };
    }
    done = await WebOrder.findOneAndUpdate(same, { $set, $unset: { onRoad: 1 }, $push: push(entry('delivered', s.by, why)) });
  } else return no('bad_request');
  return done ? {} : no('changed');
};

/** Cancels an accepted order: the POS order is voided, and any trip ends. */
const cancel = async (s, p) => {
  const why = clean(p.why, 80);
  if (!why) return no('why', 'Say why, the customer reads it');
  const w = okId(p.id) && (await WebOrder.findOne({ _id: p.id, outlet: s.outlet, status: { $in: ['confirmed', 'preparing', 'ready'] } }).lean());
  if (!w) return no('changed');
  /* the cash first: a cancelled order with money taken for it would leave that money nowhere */
  if (w.pay.state === 'collected') return no('cash', 'The rider has taken the cash for it already');
  const done = await WebOrder.findOneAndUpdate(
    { _id: w._id, status: { $in: ['confirmed', 'preparing', 'ready'] }, 'pay.state': { $in: ['due', 'paid'] } },
    { $set: { ...gone_('none'), status: 'cancelled', reason: why, 'pay.state': 'void', 'times.done': new Date(), 'issue.open': false }, $unset: { onRoad: 1 }, $push: push(entry('cancelled', s.by, why)) }
  );
  if (!done) return no('changed');
  await bridge.voidOrder(s.outlet, w.pos.id, why, s.by); // the sweep does this again if the server stops right here
  return { prepaid: w.pay.state === 'paid' };
};

/** The rider hands the cash in. Only now is the POS order paid, so the drawer counts the money once. */
const cash = async (s, p) => {
  const ids = (Array.isArray(p.ids) ? p.ids : []).filter(okId).slice(0, 100);
  if (!ids.length) return no('empty', 'Tick the orders whose cash is here');
  const list = await WebOrder.find({ _id: { $in: ids }, outlet: s.outlet, 'pay.state': 'collected', status: 'completed' }).lean();
  let sum = 0;
  let n = 0;
  for (const w of list) {
    if (!(await bridge.markCash(s.outlet, w.pos.id))) continue;
    const done = await WebOrder.updateOne({ _id: w._id, 'pay.state': 'collected' }, { $set: { 'pay.state': 'handed', 'pay.handedAt': new Date(), 'pay.handedBy': s.by }, $push: push(entry('cash_handed_in', s.by, `Rs ${w.pay.amount} from ${w.pay.riderName}`)) });
    if (done.modifiedCount) {
      sum += w.pay.amount;
      n += 1;
    }
  }
  return { sum, n };
};

/** The customer has sent the money by bank transfer, and the shop has seen it: the rider takes nothing. */
const prepaid = async (s, p) => {
  const w = okId(p.id) && (await WebOrder.findOneAndUpdate(
    { _id: p.id, outlet: s.outlet, service: 'delivery', status: { $in: ['confirmed', 'preparing', 'ready'] }, 'pay.state': 'due' },
    [{ $set: { method: 'Transfer', 'pay.state': 'paid', 'pay.amount': { $round: ['$total', 0] }, log: { $concatArrays: ['$log', [entry('prepaid', s.by, 'Bank transfer')]] } } }],
    { returnDocument: 'after', updatePipeline: true }
  ));
  if (!w) return no('changed');
  await bridge.markPrepaid(s.outlet, w.pos.id); // the sweep does this again if the server stops right here
  return {};
};

/* ---- the owner: riders, setup, the menu's links ---- */
const saveRider = async (s, p) => {
  if (!s.owner) return no('not_allowed');
  const set = {};
  if (p.name !== undefined || !p.id) {
    set.name = clean(p.name, 40);
    if (set.name.length < 2) return no('name', "Write the rider's name");
  }
  if (p.phone !== undefined || !p.id) {
    set.phone = mobile(p.phone);
    if (!set.phone) return no('phone', 'Write a mobile number like 0300 1234567');
  }
  if (p.pin || !p.id) {
    if (!/^\d{6}$/.test(String(p.pin))) return no('pin', 'The PIN is 6 digits');
    if (/^(\d)\1{5}$/.test(p.pin) || '0123456789 9876543210'.includes(p.pin)) return no('pin', 'That PIN is too easy to guess');
    set.pinHash = await bcrypt.hash(String(p.pin), 10);
    set.fails = 0;
    set.lockedUntil = null;
  }
  if (p.active !== undefined) set.active = p.active === true;
  try {
    if (!p.id) {
      await Rider.create({ outlet: s.outlet, ...set });
      return {};
    }
    const r = okId(p.id) && (await Rider.findOne({ _id: p.id, outlet: s.outlet }));
    if (!r) return no('not_found', 'That rider is not on the list');
    if (set.active === false && (await WebOrder.exists({ 'delivery.rider': String(r._id), 'delivery.status': { $in: riders.LIVE }, status: { $in: WebOrder.OPEN } }))) {
      return no('has_jobs', `${r.name} still has an order. Give it to someone else first.`);
    }
    await Rider.updateOne({ _id: r._id }, { $set: set });
    if (set.pinHash || set.active === false) await riders.endSessions(r._id, 'signed_out');
  } catch (e) {
    if (e?.code === 11000) return no('phone', 'Another rider has this number');
    throw e;
  }
  return {};
};

const ACTIONS = {
  queue: { run: queue },
  accept: { need: 'accept', run: accept },
  reject: { need: 'accept', run: reject },
  kitchen: { need: 'accept', run: kitchen },
  cancel: { need: 'accept', run: cancel },
  assign: { need: 'dispatch', run: assign },
  unassign: { need: 'dispatch', run: unassign },
  resolve: { need: 'dispatch', run: resolve },
  cash: { need: 'cash', run: cash },
  prepaid: { need: 'cash', run: prepaid },
  rider: { need: 'riders', run: saveRider },
  setup: {
    need: 'setup',
    run: async (s, p) => {
      if (!s.owner) return no('not_allowed');
      if (p.save) {
        const r = await setup.saveSetup(s.outlet, p.save);
        if (r.error) return r;
      }
      const cfg = await setup.getSetup(s.outlet);
      return { setup: cfg, phases: setup.phaseList(cfg), missing: setup.missing(cfg), links: await menu.linkList(s.outlet) };
    },
  },
  link: {
    need: 'setup',
    run: async (s, p) => {
      if (!s.owner) return no('not_allowed');
      const r = p.usual === true ? await menu.linkUsual(s.outlet, s.by) : await menu.setLink(s.outlet, p.key, p.item, s.by);
      return r.error ? r : { ...r, links: await menu.linkList(s.outlet) };
    },
  },
};

const rpc = async (name, p = {}) => {
  if (!setup.enabled()) return { ok: false, error: 'off' };
  const a = Object.hasOwn(ACTIONS, name) ? ACTIONS[name] : null;
  if (!a) return { ok: false, error: 'unknown_rpc' };
  const s = await staffOf(p.token);
  if (s.error) return { ok: false, error: s.error };
  if (a.need && !s.may(a.need)) return { ok: false, error: 'not_allowed', message: 'That is not switched on for you. Ask the super admin.' };
  const r = await a.run(s, p);
  return r.error ? { ok: false, ...r } : { ok: true, ...r };
};

module.exports = { rpc };
