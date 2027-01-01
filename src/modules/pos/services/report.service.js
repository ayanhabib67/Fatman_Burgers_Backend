const Record = require('../models/Record');
const Review = require('../models/Review');
const Vendor = require('../models/Vendor');
const VendorPayment = require('../models/VendorPayment');
const { findActiveDevice } = require('./auth.service');
const { stockBetween } = require('./history.service');
const gasService = require('./gas.service');
const { buildFigures } = require('../report/figures');
const { reportPdf } = require('../report/pdf');
const { reportXlsx } = require('../report/xlsx');
const { SECTIONS } = require('../report/sections');
const { sectionPdf, sectionXlsx } = require('../report/sectionFile');
const { register } = require('../report/stockRegister');

/*
 * The reports the owner downloads from POS Admin, as PDF or Excel: the full sales report (31 Dec 2026), and since
 * 1 Jan 2027 each section on its own (`section`, see report/sections.js). Read-only.
 */
const DAY_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const SPAN = 100; // days one report may cover, as in the stock register
const DAY_MS = 86400000;
const TZ_MS = 5 * 3600000;
const CUTOFF_MS = 4 * 3600000;
const isoOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const bizDay = (ms) => isoOf(ms + TZ_MS - CUTOFF_MS);
const isDay = (d) => DAY_RE.test(d) && isoOf(Date.parse(`${d}T00:00:00Z`)) === d;
const FORMATS = {
  pdf: { full: reportPdf, section: sectionPdf, type: 'application/pdf' },
  xlsx: { full: reportXlsx, section: sectionXlsx, type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
};

const alive = { 'data.deleted': { $ne: true } };
const withDay = (r) => ({ ...r.data, day: r.day });
const between = (from, to) => ({ $gte: from, $lte: to });

/* orders of these days without the voided ones; a void may be written on a later day than its order */
const ordersOf = async ({ outlet, from, to }, more = {}) => {
  const rows = await Record.find({ outlet, kind: 'orders', day: between(from, to), ...more }).select('id day data').lean();
  const voided = new Set(
    (await Record.find({ outlet, kind: 'voided', id: { $in: rows.map((o) => o.id) } }).select('id').lean()).map((r) => r.id)
  );
  return { orders: rows.filter((o) => !voided.has(o.id)).map(withDay), voided: voided.size };
};
const booksOf = async ({ outlet, from, to }, kind, more = {}) =>
  (await Record.find({ outlet, kind, day: between(from, to), ...alive, ...more }).select('day data').lean()).map(withDay);

const figuresOf = async (q) => {
  const [{ orders, voided }, expenses] = await Promise.all([ordersOf(q), booksOf(q, 'expenses')]);
  return { ...buildFigures({ from: q.from, to: q.to, openDay: q.today, orders, expenses }), voided, madeAt: q.now };
};

/* HR's books. Loaded when asked for, so the till does not depend on HR being there. */
const hrModel = (name) => require(`../../hr/models/${name}`);
const PERSON = { path: 'employee', select: 'displayName department', populate: { path: 'department', select: 'name' } };
const hrRows = async (model, filter, sort) => {
  ['Department', 'Employee'].forEach(hrModel); // the names come from these
  return (await hrModel(model).find(filter).populate(PERSON).sort(sort).lean()).filter((r) => r.employee);
};

/* what each kind of section reads */
const READ = {
  figures: figuresOf,
  voids: async (q) => ({ rows: await booksOf(q, 'voided') }),
  unpaid: async (q) => ({ rows: (await ordersOf(q)).orders.filter((o) => !['Cash', 'Card', 'Transfer', 'Credit'].includes(o.payment)) }),
  credit: async (q) => ({ rows: (await ordersOf(q, { 'data.payment': 'Credit' })).orders }),
  drawer: async (q) => {
    const [closes, moves] = await Promise.all([booksOf(q, 'days'), booksOf(q, 'moves')]);
    return { closes, moves };
  },
  vendors: async ({ outlet, from, to }) => {
    const [vendors, payments] = await Promise.all([
      Vendor.find({ outlet }).select('id name -_id').lean(),
      VendorPayment.find({ outlet, gone: false, day: between(from, to) }).sort({ day: 1, createdAt: 1 }).lean(),
    ]);
    return { vendors, payments };
  },
  stock: async ({ outlet, from, to }) => {
    const [src, lists] = await Promise.all([
      stockBetween(outlet, from, to),
      Record.find({ outlet, kind: { $in: ['stock', 'recipes'] }, ...alive }).select('kind data').lean(),
    ]);
    const of = (kind) => lists.filter((r) => r.kind === kind).map((r) => r.data);
    const items = of('stock');
    return { items, moves: src.moves, ins: src.ins, from, to, rows: register({ ...src, items, recipes: of('recipes'), from, to }) };
  },
  gas: async ({ outlet, from, to }) => ({ days: await gasService.daily(outlet, from, to) }),
  reviews: async ({ outlet, from, to }) => {
    const start = (day) => new Date(Date.parse(`${day}T00:00:00Z`) - TZ_MS + CUTOFF_MS);
    const rows = await Review.find({ outlet, at: { $gte: start(from), $lt: new Date(+start(to) + DAY_MS) } }).select('stars tags text name at -_id').sort({ at: 1 }).lean();
    return { rows: rows.map((r) => ({ ...r, day: bizDay(+r.at) })) };
  },
  attendance: async ({ from, to }) => ({ rows: await hrRows('AttendanceDay', { workDate: between(from, to) }, { workDate: 1 }) }),
  leave: async ({ from, to }) => ({ rows: await hrRows('LeaveRequest', { fromDate: { $lte: to }, toDate: { $gte: from } }, { fromDate: 1 }) }),
  overtime: async ({ from, to }) => ({ rows: await hrRows('OvertimeSession', { workDate: between(from, to) }, { startedAt: 1 }) }),
};

const salesReport = async (p = {}) => {
  const device = await findActiveDevice(p.token);
  if (!device) return { ok: false, error: 'auth' };
  if (device.role !== 'owner') return { ok: false, error: 'owner_only' };
  if (!device.can('pos.reports')) return { ok: false, error: 'not_allowed' };

  const key = String(p.section || '');
  const section = Object.hasOwn(SECTIONS, key) ? SECTIONS[key] : null;
  if (key && !section) return { ok: false, error: 'bad_section' };
  if (section?.needs && !device.can(section.needs)) return { ok: false, error: 'section_not_allowed' };
  const format = Object.hasOwn(FORMATS, String(p.format)) ? FORMATS[p.format] : null;
  if (!format) return { ok: false, error: 'bad_format' };
  const now = Date.now();
  const today = bizDay(now);
  const from = String(p.from || '');
  const to = String(p.to || '');
  if (!isDay(from) || !isDay(to) || from > to || to > today) return { ok: false, error: 'bad_days' };
  if (Date.parse(to) - Date.parse(from) >= SPAN * DAY_MS) return { ok: false, error: 'too_long', days: SPAN };

  const q = { outlet: device.outlet, from, to, today, now };
  const named = (what) => `Fatman_${what}_${from}_to_${to}.${p.format}`;
  if (!section) return { ok: true, name: named('Report'), what: 'the sales report', type: format.type, file: await format.full(await figuresOf(q)) };

  const made = section.make(await READ[section.from](q));
  const file = await format.section({ ...made, name: section.name, hr: section.needs?.startsWith('hr.'), from, to, openDay: to === today ? today : '', madeAt: now });
  return { ok: true, name: named(section.file), what: `the ${section.name.toLowerCase()} report`, type: format.type, file };
};

module.exports = { salesReport };
