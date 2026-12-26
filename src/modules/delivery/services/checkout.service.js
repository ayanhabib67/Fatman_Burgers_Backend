const crypto = require('crypto');
const WebOrder = require('../models/WebOrder');
const setup = require('./setup.service');
const { priceCart, publicMenu, METHODS, TAX } = require('./menu.service');
const { km } = require('./geo');
const { sha } = require('../../../shared/utils/crypto');
const { clean, mobile, round2, newRef, entry, push, limiter } = require('./util');

/* The website's side: what is for sale, what an order would cost, and placing it. */
const { OUTLET } = setup;
const TOKEN_HOURS = 48;
const OPEN_PER_PHONE = 3;

/** Everything the checkout needs to know before the customer types anything. */
const shop = async () => {
  const s = await setup.getSetup();
  const why = await setup.closedWhy(OUTLET, s);
  const ready = !setup.missing(s).length;
  return {
    live: true,
    open: !why,
    why,
    hours: s.hours,
    phone: s.phone,
    delivery: s.delivery && ready,
    pickup: s.pickup,
    phases: setup.phaseList(s).filter((p) => p.on && p.fee !== null).map(({ id, label, fee, min }) => ({ id, label, fee, min })),
    branch: s.branch,
    area: s.areaOn ? s.area : [],
    radiusKm: s.radiusKm,
    methods: METHODS,
    tax: TAX,
    menu: await publicMenu(OUTLET),
  };
};

/** Prices a cart and checks where it goes. { quote } or { error, ... }. */
const quote = async (body = {}) => {
  const service = body.service === 'pickup' ? 'pickup' : body.service === 'delivery' ? 'delivery' : '';
  if (!service) return { error: 'service' };
  const method = String(body.method || 'Cash');
  if (!METHODS[service].includes(method)) return { error: 'method' };
  const s = await setup.getSetup();
  const priced = await priceCart(OUTLET, body.cart, method);
  if (priced.error) return priced;

  let fee = 0;
  let phase = null;
  if (service === 'delivery') {
    const why = setup.missing(s).length || !s.delivery ? 'no_delivery' : '';
    if (why) return { error: why };
    phase = setup.phaseList(s).find((p) => p.id === body.phase && p.on && p.fee !== null) || null;
    if (body.phase && !phase) return { error: 'phase' };
    if (body.pin) {
      const no = setup.pinRefuses(s, body.pin);
      if (no) return { error: no };
    }
    if (phase && priced.food < phase.min) return { error: 'min', min: phase.min };
    fee = phase ? phase.fee : 0;
  }
  const total = round2(priced.food + priced.tax + fee);
  return { s, phase, priced, fee, total, service, method, quote: { food: priced.food, rate: priced.rate, tax: priced.tax, fee, feeKnown: service === 'pickup' || Boolean(phase), total, pay: Math.round(total), lines: priced.lines.map((l) => ({ n: l.n, q: l.q, p: l.p })) } };
};

const tokenFor = async (idem) => crypto.createHmac('sha256', await setup.trackSecret()).update(idem).digest('base64url');
const placed = async (w, replay) => ({ ref: w.ref, token: await tokenFor(w.idem), replay });

const perPhone = limiter(12, 60 * 60000);

/**
 * Saves the order, then says so. `idem` is made by the browser once per checkout: the same key gives back the same
 * order, whether the customer tapped twice, the network retried, or the answer got lost.
 */
const place = async (body = {}) => {
  const idem = String(body.idem || '');
  if (!/^[A-Za-z0-9-]{20,64}$/.test(idem)) return { error: 'idem' };
  const had = await WebOrder.findOne({ idem }).lean();
  if (had) return placed(had, true);

  const customer = { name: clean(body.name, 40), phone: mobile(body.phone) };
  if (customer.name.length < 2) return { error: 'name' };
  if (!customer.phone) return { error: 'phone' };
  const q = await quote(body);
  if (q.error) return q;

  let address;
  let pin = null;
  if (q.service === 'delivery') {
    if (!q.phase) return { error: 'phase' };
    if (!body.pin) return { error: 'pin' };
    address = { phase: q.phase.id, phaseLabel: q.phase.label, street: clean(body.street, 80), house: clean(body.house, 40), landmark: clean(body.landmark, 80) };
    if (!address.street) return { error: 'street' };
    if (!address.house) return { error: 'house' };
    pin = { lat: body.pin.lat, lng: body.pin.lng };
  }
  const closed = await setup.closedWhy(OUTLET, q.s, q.service);
  if (closed) return { error: 'closed', why: closed };
  /* the customer agreed to a total; if it is another one now they are asked again */
  if (!(Math.abs(Number(body.expect) - q.total) < 0.005)) return { error: 'price', quote: q.quote };
  if (perPhone(customer.phone)) return { error: 'too_many' };
  if ((await WebOrder.countDocuments({ 'customer.phone': customer.phone, status: { $in: WebOrder.OPEN } })) >= OPEN_PER_PHONE) return { error: 'open_orders' };

  const now = Date.now();
  const token = await tokenFor(idem);
  for (let tries = 0; ; tries++) {
    try {
      const w = await WebOrder.create({
        outlet: OUTLET, ref: newRef(), idem, tokenHash: sha(token), tokenUntil: new Date(now + TOKEN_HOURS * 3600000),
        service: q.service, acceptBy: new Date(now + q.s.acceptMins * 60000), customer, address, pin,
        distKm: pin && q.s.branch ? round2(km(q.s.branch, pin)) : 0, note: clean(body.note, 200),
        lines: q.priced.lines, food: q.priced.food, rate: q.priced.rate, tax: q.priced.tax, fee: q.fee, total: q.total, method: q.method,
        times: { placed: new Date(now) }, log: [entry('placed', 'Customer')],
      });
      return placed(w, false);
    } catch (e) {
      if (e?.code !== 11000 || tries > 4) throw e;
      const twin = await WebOrder.findOne({ idem }).lean(); // two taps at the same instant
      if (twin) return placed(twin, true);
    }
  }
};

/** After a lost answer: did the order with this key arrive? */
const find = async (idem) => {
  const w = /^[A-Za-z0-9-]{20,64}$/.test(String(idem || '')) ? await WebOrder.findOne({ idem }).lean() : null;
  return w ? placed(w, true) : { error: 'not_found' };
};

/* ---- the customer's tracking page ---- */
const FRESH_MS = 30000;
const byToken = async (token) =>
  /^[A-Za-z0-9_-]{43}$/.test(String(token || '')) ? WebOrder.findOne({ tokenHash: sha(token), tokenUntil: { $gt: new Date() } }).lean() : null;

const stageOf = (w) => {
  if (['rejected', 'expired', 'cancelled'].includes(w.status)) return w.status;
  if (w.delivery.status === 'failed') return 'failed';
  if (w.status === 'completed') return 'delivered';
  if (w.delivery.status === 'arrived') return 'arrived';
  if (w.delivery.status === 'on_way') return 'on_way';
  return w.status;
};

const view = async (w) => {
  const s = await setup.getSetup(w.outlet);
  const away = ['on_way', 'arrived'].includes(w.delivery.status) && w.status !== 'completed';
  const t = w.times || {};
  return {
    ref: w.ref, no: w.pos?.no || 0, service: w.service, stage: stageOf(w), reason: w.reason, updatedAt: w.updatedAt.getTime(), acceptBy: w.acceptBy.getTime(),
    times: Object.fromEntries(Object.entries(t).filter(([, v]) => v).map(([k, v]) => [k, new Date(v).getTime()])),
    name: w.customer.name, phone: w.customer.phone,
    to: w.service === 'delivery' ? { ...w.address, pin: w.pin } : null,
    items: w.lines.map((l) => ({ n: l.n, q: l.q, p: l.p, key: l.key || '', parts: (l.parts || []).map((p) => (p.q * l.q > 1 ? `${p.q * l.q}× ${p.n}` : p.n)), mods: (l.mods || []).map((m) => m.n), note: l.note || '' })),
    food: w.food, rate: w.rate, tax: w.tax, discount: w.discount, fee: w.fee, total: w.total, pay: Math.round(w.total), method: w.method,
    paid: ['collected', 'handed', 'paid'].includes(w.pay.state),
    shopPhone: s.phone, branch: s.branch,
    rider: away
      ? { name: w.delivery.riderName.split(' ')[0], fix: w.fix ? { lat: w.fix.lat, lng: w.fix.lng, acc: w.fix.acc, at: w.fix.at.getTime(), fresh: Date.now() - w.fix.at.getTime() <= FRESH_MS } : null }
      : null,
    now: Date.now(),
  };
};
const track = async (token) => {
  const w = await byToken(token);
  return w ? { order: await view(w) } : { error: 'not_found' };
};

/** The customer changed their mind before the restaurant accepted. */
const cancel = async (token) => {
  const w = await byToken(token);
  if (!w) return { error: 'not_found' };
  const done = await WebOrder.findOneAndUpdate(
    { _id: w._id, status: 'placed', 'pos.id': 0 },
    { $set: { status: 'cancelled', reason: 'Cancelled by the customer', 'pay.state': 'void', 'times.done': new Date() }, $push: push(entry('cancelled', 'Customer')) },
    { returnDocument: 'after' }
  ).lean();
  return done ? { order: await view(done) } : { error: 'too_late' };
};

module.exports = { shop, quote, place, find, track, cancel, stageOf, FRESH_MS };
