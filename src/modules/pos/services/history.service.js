const Record = require('../models/Record');
const { findActiveDevice, creditPassOk } = require('./auth.service');
const { getAuth } = require('./settings.service');

/* A whole month for the owner dashboard. Devices keep only recent days, so older
   months come from here. Read-only: orders (without voided ones), expenses and voided. */
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const MAX_ROWS = 20000;

const history = async (p = {}) => {
  const device = await findActiveDevice(p.token);
  if (!device) return { ok: false, error: 'auth' };
  if (device.role !== 'owner') return { ok: false, error: 'owner_only' };

  const month = String(p.month || '');
  if (!MONTH_RE.test(month)) return { ok: false, error: 'bad_month' };

  const rows = await Record.find({
    outlet: device.outlet,
    kind: { $in: ['orders', 'expenses', 'voided'] },
    day: { $gte: `${month}-01`, $lte: `${month}-31` },
  })
    .select('kind id data')
    .limit(MAX_ROWS)
    .lean();

  const orderIds = rows.filter((r) => r.kind === 'orders').map((r) => r.id);
  const voidedIds = new Set(
    orderIds.length
      ? (
          await Record.find({ outlet: device.outlet, kind: 'voided', id: { $in: orderIds } })
            .select('id')
            .lean()
        ).map((r) => r.id)
      : []
  );

  const out = { orders: [], expenses: [], voided: [] };
  for (const r of rows) {
    if (r.kind === 'orders' && voidedIds.has(r.id)) continue;
    out[r.kind].push(r.data);
  }

  return { ok: true, month, ...out, truncated: rows.length >= MAX_ROWS };
};

/* Staff credit for one month (14 Dec 2026): only the Credit orders, without voided ones.
   The owner reads it as is; the counter needs the pass its Credit PIN gave it (auth.creditUnlock). */
const creditMonth = async (p = {}) => {
  const device = await findActiveDevice(p.token);
  if (!device) return { ok: false, error: 'auth' };
  if (!['barista', 'owner'].includes(device.role)) return { ok: false, error: 'role' };
  if (device.role !== 'owner' && !creditPassOk(await getAuth(device.outlet), device, p.pass)) {
    return { ok: false, error: 'credit_locked' };
  }

  const month = String(p.month || '');
  if (!MONTH_RE.test(month)) return { ok: false, error: 'bad_month' };

  const rows = await Record.find({
    outlet: device.outlet,
    kind: 'orders',
    day: { $gte: `${month}-01`, $lte: `${month}-31` },
    'data.payment': 'Credit',
  })
    .select('id data')
    .limit(MAX_ROWS)
    .lean();

  const ids = rows.map((r) => r.id);
  const voidedIds = new Set(
    ids.length
      ? (await Record.find({ outlet: device.outlet, kind: 'voided', id: { $in: ids } }).select('id').lean()).map((r) => r.id)
      : []
  );

  return {
    ok: true,
    month,
    orders: rows.filter((r) => !voidedIds.has(r.id)).map((r) => r.data),
    truncated: rows.length >= MAX_ROWS,
  };
};

/*
 * Today so far, for the owner's modules page (15 Dec 2026). Same sums as the dashboard's Today tab:
 * sales = every order's total on today's business day (04:00 to 04:00 Pakistan time), voided ones out;
 * orders leaves remakes and changes out. Also sales per hour and yesterday's sales by this time.
 */
const TZ_MS = 5 * 60 * 60000;
const CUTOFF_HOUR = 4;
const IMPORT_ID_MIN = 1e14;
const bizDay = (ms) => {
  const d = new Date(ms + TZ_MS - CUTOFF_HOUR * 60 * 60000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
};
// hours since the day opened (0 = 04:00-05:00 ... 23 = 03:00-04:00), from the order's own clock
const slotOf = (ms) => Math.floor((((ms + TZ_MS) / 3600000 - CUTOFF_HOUR) % 24 + 24) % 24);

const today = async (p = {}) => {
  const device = await findActiveDevice(p.token);
  if (!device) return { ok: false, error: 'auth' };
  if (device.role !== 'owner') return { ok: false, error: 'owner_only' };

  const now = Date.now();
  const day = bizDay(now);
  const prev = bizDay(now - 24 * 3600000);
  const rows = await Record.find({ outlet: device.outlet, kind: 'orders', day: { $in: [day, prev] } })
    .select('id day data')
    .limit(MAX_ROWS)
    .lean();
  const ids = rows.map((r) => r.id);
  const voided = new Set(
    ids.length
      ? (await Record.find({ outlet: device.outlet, kind: 'voided', id: { $in: ids } }).select('id').lean()).map((r) => r.id)
      : []
  );

  const hours = new Array(24).fill(0);
  let sales = 0, orders = 0, unpaid = 0, prevByNow = 0, prevAll = 0;
  const nowSlot = slotOf(now);
  for (const r of rows) {
    if (voided.has(r.id)) continue;
    const o = r.data || {};
    const total = Number(o.total) || 0;
    const id = Number(o.id);
    const at = id > 0 && id < IMPORT_ID_MIN ? id : Number(o.u) || 0;
    if (r.day === day) {
      sales += total;
      if (!o.remake && !o.adj) orders += 1;
      if (o.payment === 'Unpaid') unpaid += total;
      if (at) hours[slotOf(at)] += total;
    } else {
      prevAll += total;
      if (at && slotOf(at) <= nowSlot) prevByNow += total;
    }
  }
  return { ok: true, day, sales, orders, unpaid, hours, nowSlot, prevByNow, prevAll };
};

/*
 * Stock for the owner's register (25 Dec 2026): everything that moved stock between two days, plus what is
 * needed to know the balance the first day opened with: each item's last count before it, and all that
 * happened since. The till does the sums, the same ones it does for today (stock.js). Read-only.
 */
const DAY_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const STOCK_SPAN = 100; // days a register may cover
const STOCK_BACK = 62; // how far back a count is still followed from; an older one needs counting again
const plusDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const alive = { 'data.deleted': { $ne: true } };

const stockRows = async (p = {}) => {
  const device = await findActiveDevice(p.token);
  if (!device) return { ok: false, error: 'auth' };
  if (device.role !== 'owner') return { ok: false, error: 'owner_only' };

  const from = String(p.from || ''), to = String(p.to || '');
  if (!DAY_RE.test(from) || !DAY_RE.test(to) || from > to || plusDays(from, STOCK_SPAN) < to) return { ok: false, error: 'bad_days' };

  return { ok: true, from, to, ...(await stockBetween(device.outlet, from, to)) };
};

/** The rows themselves, for the register on the till and for the Inventory report (report.service). */
const stockBetween = async (outlet, from, to) => {
  const floor = plusDays(from, -STOCK_BACK);
  const cameIn = { $or: [{ kind: 'expenses', 'data.s': { $gt: 0 } }, { kind: 'stockmoves', 'data.kind': 'in' }] };
  const [counts, arrivals] = await Promise.all([
    Record.aggregate([
      { $match: { outlet, kind: 'stockmoves', day: { $lt: from }, 'data.kind': 'count', ...alive } },
      { $sort: { 'data.id': -1 } },
      { $group: { _id: '$data.s', data: { $first: '$data' } } },
    ]),
    Record.aggregate([
      { $match: { outlet, day: { $gte: floor, $lt: from }, ...cameIn, ...alive } },
      { $group: { _id: '$data.s', day: { $min: '$day' } } },
    ]),
  ]);
  const last = new Map(counts.map((c) => [Number(c._id), String(c.data.iso || '')]));
  const start = [
    from,
    ...[...last.values()].filter((day) => day >= floor),
    ...arrivals.filter((a) => !last.has(Number(a._id))).map((a) => a.day),
  ].sort()[0];

  const day = { $gte: start, $lte: to };
  const [moves, ins, orders] = await Promise.all([
    Record.find({ outlet, kind: 'stockmoves', day, ...alive }).select('data').limit(MAX_ROWS).lean(),
    Record.find({ outlet, kind: 'expenses', day, 'data.s': { $gt: 0 }, ...alive }).select('data').limit(MAX_ROWS).lean(),
    Record.find({ outlet, kind: 'orders', day }).select('id data.id data.iso data.u data.time data.items').limit(MAX_ROWS).lean(),
  ]);
  const voided = new Set(
    (await Record.find({ outlet, kind: 'voided', id: { $in: orders.map((o) => o.id) } }).select('id').lean()).map((r) => r.id)
  );
  /* only what the recipes need of an order */
  const line = (i) => ({
    c: i.c, n: i.n, q: i.q,
    ...(i.cancel ? { cancel: true } : {}),
    ...(i.parts?.length ? { parts: i.parts } : {}),
    ...(i.mods?.length ? { mods: i.mods.map((m) => ({ n: m.n })) } : {}),
  });
  const held = new Set(moves.map((r) => String(r.data.id)));

  return {
    start,
    moves: [...counts.map((c) => c.data).filter((d) => !held.has(String(d.id))), ...moves.map((r) => r.data)],
    ins: ins.map((r) => r.data),
    orders: orders
      .filter((o) => !voided.has(o.id))
      .map(({ data: o }) => ({ id: o.id, iso: o.iso, u: o.u, time: o.time, items: (o.items || []).filter(Boolean).map(line) })),
    truncated: [moves, ins, orders].some((l) => l.length >= MAX_ROWS),
  };
};

module.exports = { history, creditMonth, today, stockRows, stockBetween };
