const Record = require('../models/Record');
const Journal = require('../models/Journal');
const Vendor = require('../models/Vendor');
const VendorPayment = require('../models/VendorPayment');
const { findActiveDevice } = require('./auth.service');

/*
 * All the money going out, in one list (1 Jan 2027): what the counter spent, what was entered in POS Admin, and what
 * vendors were paid. It only reads; each entry stays in its own book and is corrected there.
 *
 * Every row is in one group, so nothing is counted twice:
 *   counter  expenses entered at the counter, and advances given there
 *   admin    expenses entered in POS Admin
 *   vendor   payments to vendors
 *   account  goods a vendor brought on credit. No money has gone out for them yet: it goes out as a vendor payment.
 * "Money out" is the first three.
 */
const DAY_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const isDay = (d) => DAY_RE.test(d) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;
const SPAN = 100; // days at a time, as in the reports
const MAX_ROWS = 3000;
const GROUPS = ['counter', 'admin', 'vendor', 'account'];
const METHODS = { Cash: 'by cash', Cheque: 'by cheque', Transfer: 'by account transfer' };

const num = (v) => Number(v) || 0;
const r2 = (n) => Math.round(n * 100) / 100;
const text = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/* which side first wrote each expense, and who: a price added later in POS Admin does not make it the admin's */
const firstWrites = async (outlet, ids) => {
  const rows = await Journal.aggregate([
    { $match: { outlet, kind: 'expenses', id: { $in: ids } } },
    { $sort: { id: 1, rev: 1 } },
    { $group: { _id: '$id', role: { $first: '$role' }, account: { $first: '$account' }, device: { $first: '$device' } } },
  ]);
  return new Map(rows.map((r) => [r._id, { role: r.role, by: r.account ? /\(([^()]+)\)$/.exec(r.device || '')?.[1] || '' : '' }]));
};

const expenseRows = async (outlet, day) => {
  const [rows, vendors] = await Promise.all([
    Record.find({ outlet, kind: 'expenses', day, 'data.deleted': { $nin: [true, 'true'] } }).select('id day data').lean(),
    Vendor.find({ outlet, gone: false, limit: { $gt: 0 } }).select('name since items').lean(),
  ]);
  const first = await firstWrites(outlet, rows.map((r) => r.id));
  return rows.map(({ id, day: on, data: e }) => {
    const side = first.get(id)?.role === 'owner' ? 'admin' : 'counter';
    const vendor = e.till === false && num(e.s) ? vendors.find((v) => on >= v.since && v.items.includes(num(e.s))) : null;
    const items = Array.isArray(e.items) && e.items.length > 1 ? e.items.map((i) => `${text(i?.n, 40)} ${num(i?.a).toLocaleString('en-US')}`).join(', ') : '';
    return {
      id: `e${id}`, at: num(id), day: on, time: text(e.time, 30), group: vendor ? 'account' : side, side,
      name: text(e.name, 80) || 'No name', detail: items, by: text(e.by || first.get(id)?.by, 30), amount: r2(num(e.amount)), noPrice: !(num(e.amount) > 0),
      how: vendor ? `on ${vendor.name}'s account, paid later as a vendor payment` : e.till === false ? 'not from the drawer' : 'cash from the drawer',
    };
  });
};

const advanceRows = async (outlet, day) => {
  const rows = await Record.find({ outlet, kind: 'moves', day, 'data.deleted': { $nin: [true, 'true'] }, 'data.amount': { $lt: 0 }, $or: [{ 'data.adv': { $gt: '' } }, { 'data.sir': true }] }).select('id day data').lean();
  return rows.map(({ id, day: on, data: m }) => ({
    id: `m${id}`, at: num(id), day: on, time: text(m.time, 30), group: 'counter', side: 'counter',
    name: m.adv ? `Advance to ${text(m.adv, 40)}` : 'Money for Sheraz', detail: text(m.note, 60), by: text(m.by, 30), amount: r2(-num(m.amount)), how: 'cash from the drawer',
  }));
};

const vendorRows = async (outlet, day) => {
  const [rows, vendors] = await Promise.all([VendorPayment.find({ outlet, gone: false, day }).lean(), Vendor.find({ outlet }).select('id name').lean()]);
  const names = new Map(vendors.map((v) => [v.id, v.name]));
  return rows.map((p) => ({
    id: `v${p.id}`, at: +p.createdAt, day: p.day, time: '', group: 'vendor', side: 'admin', vendor: p.vendor,
    name: names.get(p.vendor) || 'Removed vendor', detail: `${p.material}, ${num(p.qty).toLocaleString('en-US')} ${p.unit}`.trim(), by: p.paidBy, amount: p.amount, how: METHODS[p.method] || '',
  }));
};

const list = async (p = {}) => {
  const device = await findActiveDevice(p.token);
  if (!device) return { ok: false, error: 'auth' };
  if (device.role !== 'owner') return { ok: false, error: 'owner_only' };
  if (!device.can('pos.vendors')) return { ok: false, error: 'not_allowed' };
  const from = String(p.from || '');
  const to = String(p.to || '');
  if (!isDay(from) || !isDay(to) || from > to) return { ok: false, error: 'bad_dates' };
  if ((Date.parse(to) - Date.parse(from)) / 86400000 >= SPAN) return { ok: false, error: 'too_long' };

  const { outlet } = device;
  const day = { $gte: from, $lte: to };
  /* advances are staff pay: only for someone who may open Advances */
  const advances = device.can('pos.advance');
  const rows = (await Promise.all([expenseRows(outlet, day), advances ? advanceRows(outlet, day) : [], vendorRows(outlet, day)])).flat();
  rows.sort((a, b) => b.day.localeCompare(a.day) || b.at - a.at);

  const totals = Object.fromEntries(GROUPS.map((g) => [g, { amount: 0, count: 0 }]));
  for (const r of rows) {
    totals[r.group].amount = r2(totals[r.group].amount + r.amount);
    totals[r.group].count += 1;
  }
  const out = ['counter', 'admin', 'vendor'].map((g) => totals[g]);
  totals.out = { amount: r2(out.reduce((n, t) => n + t.amount, 0)), count: out.reduce((n, t) => n + t.count, 0) };
  return { ok: true, from, to, totals, advances, rows: rows.slice(0, MAX_ROWS), cut: rows.length > MAX_ROWS };
};

module.exports = { list };
