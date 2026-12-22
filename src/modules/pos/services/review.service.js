const Review = require('../models/Review');
const Record = require('../models/Record');
const { findActiveDevice } = require('./auth.service');

/* Customer reviews (22 Dec 2026).
   The receipt's QR code opens /review/?o=<order id in base 36>. The page is public, so what it can ask for is
   small: the order's number and the names of what was on it. No customer, no prices, no phone. Only the owner
   reads the reviews. */

const OUTLET = 'fatman';
const DAY = 24 * 60 * 60 * 1000;
const ORDER_DAYS = 45; // a receipt older than this no longer opens its order

/* tries per address: a whole table on the shop's WiFi shares one, a script guessing order ids does not get far */
const WINDOW = 10 * 60 * 1000;
const LIMIT = { open: 60, send: 20 };
const tries = new Map();
const tooMany = (what, ip) => {
  const now = Date.now();
  if (tries.size > 5000) for (const [k, v] of tries) if (v.until < now) tries.delete(k);
  const key = `${what}:${ip}`;
  const t = tries.get(key);
  if (!t || t.until < now) {
    tries.set(key, { n: 1, until: now + WINDOW });
    return false;
  }
  t.n += 1;
  return t.n > LIMIT[what];
};

const clean = (v, max) =>
  String(v == null ? '' : v)
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, max);

const findOrder = async (o) => {
  if (!/^[0-9a-z]{7,10}$/.test(String(o || ''))) return null;
  const id = parseInt(o, 36);
  const now = Date.now();
  if (id > now + DAY || id < now - ORDER_DAYS * DAY) return null; // order ids are the time they were rung
  return Record.findOne({ outlet: OUTLET, kind: 'orders', id: String(id) }).lean();
};

const itemNames = (data) => {
  const names = (Array.isArray(data.items) ? data.items : [])
    .filter((it) => it && it.n && it.c !== 'Add-ons' && !(it.p < 0))
    .map((it) => clean(it.n, 40));
  return [...new Set(names)].slice(0, 8);
};

/* the page opens */
const open = async (p = {}, ip = '') => {
  if (tooMany('open', ip)) return { ok: false, error: 'too_many' };
  const rec = await findOrder(p.o);
  if (!rec) return { ok: true, order: null, done: 0 };
  const had = await Review.findOne({ outlet: OUTLET, ref: rec.id }).select('stars').lean();
  return { ok: true, order: { no: Number(rec.data.no) || 0, items: itemNames(rec.data) }, done: had ? had.stars : 0 };
};

/* the customer sends it */
const send = async (p = {}, ip = '') => {
  const stars = Number(p.stars);
  if (!Number.isInteger(stars) || stars < 1 || stars > 5) return { ok: false, error: 'stars' };
  if (tooMany('send', ip)) return { ok: false, error: 'too_many' };
  const rec = await findOrder(p.o);
  const phone = clean(p.phone, 20).replace(/[^\d+]/g, '');
  try {
    await Review.create({
      outlet: OUTLET,
      ref: rec ? rec.id : '',
      stars,
      tags: [...new Set((Array.isArray(p.tags) ? p.tags : []).slice(0, 14).map((t) => clean(t, 40)).filter(Boolean))],
      text: clean(p.text, 600),
      name: clean(p.name, 40),
      phone: phone.replace(/\D/g, '').length >= 7 ? phone : '',
      at: new Date(),
    });
  } catch (e) {
    if (e && e.code === 11000) return { ok: true, already: true };
    throw e;
  }
  return { ok: true };
};

const summary = (rows) => {
  const by = [0, 0, 0, 0, 0];
  rows.forEach((r) => {
    by[r._id - 1] = r.n;
  });
  const count = by.reduce((a, n) => a + n, 0);
  const sum = by.reduce((a, n, i) => a + n * (i + 1), 0);
  return { count, avg: count ? Math.round((sum / count) * 10) / 10 : null, by };
};
const countStars = (match) => Review.aggregate([{ $match: match }, { $group: { _id: '$stars', n: { $sum: 1 } } }]);

/* the owner's Reviews page: the last 200, each with the order it was for */
const list = async (p = {}) => {
  const device = await findActiveDevice(p.token);
  if (!device) return { ok: false, error: 'auth' };
  if (device.role !== 'owner') return { ok: false, error: 'owner_only' };
  const { outlet } = device;
  const [rows, all, month] = await Promise.all([
    Review.find({ outlet }).sort({ at: -1 }).limit(200).lean(),
    countStars({ outlet }),
    countStars({ outlet, at: { $gte: new Date(Date.now() - 30 * DAY) } }),
  ]);
  const refs = rows.map((r) => r.ref).filter(Boolean);
  const recs = refs.length ? await Record.find({ outlet, kind: 'orders', id: { $in: refs } }).lean() : [];
  const orders = new Map(recs.map((r) => [r.id, r.data]));
  return {
    ok: true,
    all: summary(all),
    month: summary(month),
    reviews: rows.map((r) => {
      const o = orders.get(r.ref);
      return {
        id: String(r._id),
        at: r.at.getTime(),
        stars: r.stars,
        tags: r.tags,
        text: r.text,
        name: r.name || (o && o.customer && o.customer !== 'Walk-in' ? o.customer : ''),
        phone: r.phone,
        order: o
          ? { no: o.no, date: o.date, svc: o.svc || '', table: o.table || 0, waiter: o.waiter || '', total: o.total, items: itemNames(o) }
          : null,
      };
    }),
  };
};

module.exports = { open, send, list };
