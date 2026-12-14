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

module.exports = { history, creditMonth };
