const Record = require('../models/Record');
const { findActiveDevice } = require('./auth.service');
const { buildFigures } = require('../report/figures');
const { reportPdf } = require('../report/pdf');
const { reportXlsx } = require('../report/xlsx');

/*
 * The sales report the owner downloads from POS Admin (31 Dec 2026): sales, tax, discounts, items and
 * expenses for any days, as PDF or Excel. Read-only.
 */
const DAY_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const SPAN = 100; // days one report may cover, as in the stock register
const TZ_MS = 5 * 3600000;
const CUTOFF_MS = 4 * 3600000;
const isoOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const isDay = (d) => DAY_RE.test(d) && isoOf(Date.parse(`${d}T00:00:00Z`)) === d;
const FORMATS = {
  pdf: { make: reportPdf, type: 'application/pdf' },
  xlsx: { make: reportXlsx, type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
};

const salesReport = async (p = {}) => {
  const device = await findActiveDevice(p.token);
  if (!device) return { ok: false, error: 'auth' };
  if (device.role !== 'owner') return { ok: false, error: 'owner_only' };
  if (!device.can('pos.reports')) return { ok: false, error: 'not_allowed' };

  const format = Object.hasOwn(FORMATS, String(p.format)) ? FORMATS[p.format] : null;
  if (!format) return { ok: false, error: 'bad_format' };
  const now = Date.now();
  const today = isoOf(now + TZ_MS - CUTOFF_MS);
  const from = String(p.from || '');
  const to = String(p.to || '');
  if (!isDay(from) || !isDay(to) || from > to || to > today) return { ok: false, error: 'bad_days' };
  if (Date.parse(to) - Date.parse(from) >= SPAN * 86400000) return { ok: false, error: 'too_long', days: SPAN };

  const { outlet } = device;
  const day = { $gte: from, $lte: to };
  const [orders, expenses] = await Promise.all([
    Record.find({ outlet, kind: 'orders', day }).select('id day data').lean(),
    Record.find({ outlet, kind: 'expenses', day, 'data.deleted': { $ne: true } }).select('day data').lean(),
  ]);
  /* a void may be written on a later day than its order */
  const voided = new Set(
    (await Record.find({ outlet, kind: 'voided', id: { $in: orders.map((o) => o.id) } }).select('id').lean()).map((r) => r.id)
  );
  const withDay = (r) => ({ ...r.data, day: r.day });
  const figures = buildFigures({
    from,
    to,
    openDay: today,
    orders: orders.filter((o) => !voided.has(o.id)).map(withDay),
    expenses: expenses.map(withDay),
  });
  figures.voided = voided.size;
  figures.madeAt = now;

  return {
    ok: true,
    name: `Fatman_Report_${from}_to_${to}.${p.format}`,
    type: format.type,
    file: await format.make(figures),
  };
};

module.exports = { salesReport };
