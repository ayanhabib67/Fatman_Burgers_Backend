const Record = require('../models/Record');
const { findActiveDevice } = require('./auth.service');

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

module.exports = { history };
