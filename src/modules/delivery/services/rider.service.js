const bcrypt = require('bcryptjs');
const WebOrder = require('../models/WebOrder');
const Rider = require('../models/Rider');
const RiderSession = require('../models/RiderSession');
const { sha, randomToken } = require('../../../shared/utils/crypto');
const { gone } = require('./posBridge.service');
const { isPlace } = require('./geo');
const { OUTLET, getSetup } = require('./setup.service');
const { clean, mobile, entry, push } = require('./util');

/* The rider's phone. Every call is checked against the order's rider AND its trip number, so once an order is given to
   someone else the first rider can neither read it nor move it, however late their phone's messages arrive. */
const LIVE = ['assigned', 'accepted', 'picked_up', 'on_way', 'arrived'];
const TRIES = 5;
const LOCK_MS = 5 * 60000;
const DUMMY = bcrypt.hashSync('no such rider', 10);

const login = async ({ phone, pin } = {}) => {
  const r = await Rider.findOne({ outlet: OUTLET, phone: mobile(phone) || '-' }).select('+pinHash');
  if (r?.lockedUntil && r.lockedUntil > new Date()) return { error: 'locked', wait: Math.ceil((r.lockedUntil - Date.now()) / 1000) };
  const ok = await bcrypt.compare(String(pin || '').slice(0, 20), r?.pinHash || DUMMY);
  if (!r || !ok) {
    if (r) {
      /* counted in the database, so tries sent side by side all count */
      const n = (await Rider.findByIdAndUpdate(r._id, { $inc: { fails: 1 } }, { returnDocument: 'after' })).fails;
      if (n >= TRIES) await Rider.updateOne({ _id: r._id }, { $set: { fails: 0, lockedUntil: new Date(Date.now() + LOCK_MS) } });
    }
    return { error: 'bad_login' };
  }
  if (!r.active) return { error: 'switched_off' };
  await Rider.updateOne({ _id: r._id }, { $set: { fails: 0, lockedUntil: null, seenAt: new Date() } });
  await RiderSession.deleteMany({ rider: String(r._id) });
  const token = randomToken();
  await RiderSession.create({ tokenHash: sha(token), rider: String(r._id) });
  return { token, ...(await me(r)) };
};

const byToken = async (token) => {
  if (!token) return null;
  const s = await RiderSession.findOne({ tokenHash: sha(token) });
  if (!s) return null;
  const r = await Rider.findOne({ _id: s.rider, active: true });
  if (r && Date.now() - s.seenAt > 60000) await RiderSession.updateOne({ _id: s._id }, { $set: { seenAt: new Date() } });
  return r;
};

/* the sign-in ends, and so does any sharing of where the phone is */
const endSessions = async (riderId, why) => {
  await RiderSession.deleteMany({ rider: String(riderId) });
  await Rider.updateOne({ _id: riderId }, { $set: { duty: false } });
  await WebOrder.updateMany(
    { 'delivery.rider': String(riderId), 'delivery.status': { $in: ['on_way', 'arrived'] } },
    { $set: { fix: null, seenAt: null, gps: { state: why, at: new Date() } } }
  );
};

const job = (w) => ({
  id: String(w._id), trip: w.delivery.trip, ref: w.ref, no: w.pos.no, status: w.delivery.status, ready: w.status === 'ready',
  since: w.delivery.since?.getTime() || 0,
  parcel: w.lines.map((l) => ({ q: l.q, n: l.n, more: [...(l.parts || []).map((p) => `${p.q * l.q}× ${p.n}`), ...(l.mods || []).map((m) => `+ ${m.n}`), l.note || ''].filter(Boolean) })),
  name: w.customer.name, phone: w.customer.phone, address: w.address, pin: w.pin, km: w.distKm, note: w.note,
  prepaid: w.pay.state === 'paid', cash: w.pay.state === 'paid' ? 0 : Math.round(w.total), collected: ['collected', 'handed'].includes(w.pay.state),
  issue: w.issue?.open ? { kind: w.issue.kind, note: w.issue.note } : null,
  seq: w.fix?.seq || 0, times: { onWay: w.times?.onWay || null, done: w.times?.done || null },
});

/** Everything on the rider's screen, read from the server: a reload or another phone shows the same. */
const me = async (r) => {
  const id = String(r._id);
  const [jobs, done, held, shop] = await Promise.all([
    WebOrder.find({ outlet: r.outlet, 'delivery.rider': id, 'delivery.status': { $in: LIVE }, status: { $in: WebOrder.OPEN } }).sort({ 'delivery.since': 1 }).lean(),
    WebOrder.find({ outlet: r.outlet, 'delivery.rider': id, 'delivery.status': 'delivered', createdAt: { $gt: new Date(Date.now() - 14 * 86400000) } })
      .select('pos.no ref address.phaseLabel total pay times').sort({ createdAt: -1 }).limit(60).lean(),
    WebOrder.aggregate([{ $match: { outlet: r.outlet, 'pay.state': 'collected', 'pay.rider': id } }, { $group: { _id: null, sum: { $sum: '$pay.amount' }, n: { $sum: 1 } } }]),
    getSetup(r.outlet),
  ]);
  await Rider.updateOne({ _id: r._id }, { $set: { seenAt: new Date() } });
  return {
    rider: { id, name: r.name, duty: r.duty },
    jobs: jobs.map(job),
    /* no address or phone of a customer once the order is delivered */
    history: done.map((w) => ({ ref: w.ref, no: w.pos.no, phase: w.address?.phaseLabel || '', at: w.times?.done ? new Date(w.times.done).getTime() : 0, cash: w.pay.rider ? w.pay.amount : 0, handed: w.pay.state === 'handed', prepaid: !w.pay.rider })),
    held: { sum: held[0]?.sum || 0, n: held[0]?.n || 0 },
    branch: shop.branch || null, // the start of the route on the rider's map
    now: Date.now(),
  };
};

const setDuty = async (r, on) => {
  if (!on && (await WebOrder.exists({ 'delivery.rider': String(r._id), 'delivery.status': { $in: LIVE }, status: { $in: WebOrder.OPEN } }))) return { error: 'has_jobs' };
  const fresh = await Rider.findByIdAndUpdate(r._id, { $set: { duty: on === true, dutyAt: new Date() } }, { returnDocument: 'after' });
  return me(fresh);
};

const ISSUES = ['no_answer', 'wrong_address', 'refused', 'bike', 'accident', 'food', 'other'];
/* action -> what the order must be like, what it becomes, and when the same tap sent again has nothing left to do */
const STEPS = {
  accept: { from: ['assigned'], to: 'accepted' },
  pickup: { from: ['accepted'], to: 'picked_up', when: { status: 'ready' }, time: 'pickedUp' },
  start: { from: ['picked_up'], to: 'on_way', time: 'onWay' },
  arrive: { from: ['on_way'], to: 'arrived', time: 'arrived' },
};

const act = async (r, { id, trip, action, why, kind, amount } = {}) => {
  const me_ = String(r._id);
  if (!/^[a-f0-9]{24}$/.test(String(id)) || !Number.isInteger(trip)) return { error: 'bad_request' };
  const mine = { _id: id, 'delivery.rider': me_, 'delivery.trip': trip };
  const w = await WebOrder.findOne(mine).lean();
  if (!w || (w.status !== 'completed' && !LIVE.includes(w.delivery.status))) return { error: 'trip_over' };
  const now = new Date();
  const go = (cond, update) => WebOrder.findOneAndUpdate({ ...mine, status: { $in: WebOrder.OPEN }, ...cond }, update, { returnDocument: 'after' }).lean();
  let done = null;
  let again = false;

  if (STEPS[action]) {
    const s = STEPS[action];
    again = w.delivery.status === s.to;
    if (!again) {
      if (action === 'pickup' && w.status !== 'ready') return { error: 'not_ready' };
      const $set = { 'delivery.status': s.to, 'delivery.since': now };
      if (s.time) $set[`times.${s.time}`] = now;
      if (action === 'start') $set.onRoad = me_;
      try {
        done = await go({ 'delivery.status': { $in: s.from }, ...(s.when || {}) }, { $set, $push: push(entry(s.to, r.name)) });
      } catch (e) {
        if (e?.code === 11000) return { error: 'other_trip' }; // one trip on the road at a time
        throw e;
      }
    }
  } else if (action === 'decline') {
    /* before the food is picked up; afterwards it is an issue for the dispatcher */
    done = await go(
      { 'delivery.status': { $in: ['assigned', 'accepted'] } },
      { $set: { 'delivery.status': 'none', 'delivery.rider': '', 'delivery.riderName': '', 'delivery.since': now }, $push: push(entry('declined', r.name, why || 'No reason given')) }
    );
  } else if (action === 'cash') {
    again = ['collected', 'handed'].includes(w.pay.state);
    if (!again) {
      if (amount !== Math.round(w.total)) return { error: 'amount', amount: Math.round(w.total) };
      done = await go(
        { 'delivery.status': 'arrived', 'pay.state': 'due', total: w.total },
        { $set: { pay: { state: 'collected', amount, rider: me_, riderName: r.name, at: now, handedAt: null, handedBy: '' } }, $push: push(entry('cash_collected', r.name, `Rs ${amount}`)) }
      );
    }
  } else if (action === 'cash_undo') {
    again = w.pay.state === 'due';
    if (!again) {
      done = await go(
        { 'delivery.status': 'arrived', 'pay.state': 'collected' },
        { $set: { pay: { state: 'due', amount: 0, rider: '', riderName: '', at: null, handedAt: null, handedBy: '' } }, $push: push(entry('cash_undone', r.name)) }
      );
    }
  } else if (action === 'deliver') {
    again = w.delivery.status === 'delivered';
    if (!again) {
      if (w.pay.state === 'due') return { error: 'cash_first' };
      done = await go(
        { 'delivery.status': 'arrived', 'pay.state': { $in: ['collected', 'paid'] } },
        { $set: { status: 'completed', 'delivery.since': now, 'times.done': now, 'issue.open': false, tokenUntil: new Date(Date.now() + 6 * 3600000), ...gone('delivered') }, $unset: { onRoad: 1 }, $push: push(entry('delivered', r.name)) }
      );
    }
  } else if (action === 'issue') {
    if (!ISSUES.includes(kind)) return { error: 'bad_request' };
    done = await go({ 'delivery.status': { $in: LIVE } }, { $set: { issue: { open: true, kind, note: clean(why, 160), at: now, by: r.name } }, $push: push(entry('issue', r.name, `${kind}${why ? `: ${why}` : ''}`)) });
  } else return { error: 'bad_request' };

  if (!done && !again) return { error: 'not_now' };
  return me(r);
};

/**
 * One reading of the phone's GPS. `age` is how old the reading was when it was sent, by the phone's own clock, so a
 * phone with the wrong time still counts right. Only the newest reading of the running trip is kept.
 */
const MAX_AGE = 30000;
const fix = async (r, { id, trip, seq, lat, lng, acc, age } = {}) => {
  if (!/^[a-f0-9]{24}$/.test(String(id)) || !Number.isInteger(trip) || !Number.isInteger(seq) || seq < 1) return { error: 'bad_request' };
  if (!isPlace({ lat, lng }) || !Number.isFinite(acc) || acc < 0 || !Number.isFinite(age) || age < -5000) return { error: 'bad_request' };
  if (age > MAX_AGE) return { error: 'stale' };
  const at = new Date(Date.now() - Math.max(0, age));
  const mine = { _id: id, 'delivery.rider': String(r._id), 'delivery.trip': trip, 'delivery.status': { $in: ['on_way', 'arrived'] } };
  const res = await WebOrder.updateOne(
    { ...mine, $or: [{ fix: null }, { 'fix.seq': { $lt: seq }, 'fix.at': { $lt: at } }] },
    { $set: { fix: { lat, lng, acc: Math.round(acc), at, seq }, seenAt: new Date(), gps: { state: 'ok', at: new Date() } } },
    { timestamps: false }
  );
  if (res.modifiedCount) return {};
  return (await WebOrder.exists(mine)) ? { error: 'old' } : { error: 'trip_over' };
};

/** The phone is there but has no reading: permission refused, no signal, or the screen was off. */
const gps = async (r, { id, trip, state } = {}) => {
  if (!/^[a-f0-9]{24}$/.test(String(id)) || !Number.isInteger(trip) || !['denied', 'unavailable', 'waiting'].includes(state)) return { error: 'bad_request' };
  const res = await WebOrder.updateOne(
    { _id: id, 'delivery.rider': String(r._id), 'delivery.trip': trip, 'delivery.status': { $in: ['on_way', 'arrived'] } },
    { $set: { gps: { state, at: new Date() }, seenAt: new Date() } },
    { timestamps: false }
  );
  return res.matchedCount ? {} : { error: 'trip_over' };
};

module.exports = { LIVE, login, byToken, endSessions, me, setDuty, act, fix, gps };
