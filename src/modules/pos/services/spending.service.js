const Record = require('../models/Record');
const Journal = require('../models/Journal');
const Vendor = require('../models/Vendor');
const VendorPayment = require('../models/VendorPayment');
const { findActiveDevice } = require('./auth.service');
const { describe, diff, pkr } = require('../../activity/tillWords');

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

const owner = async (p) => {
  const device = await findActiveDevice(p.token);
  if (!device) return { error: 'auth' };
  if (device.role !== 'owner') return { error: 'owner_only' };
  return device.can('pos.vendors') ? { device } : { error: 'not_allowed' };
};

const list = async (p = {}) => {
  const { device, error } = await owner(p);
  if (error) return { ok: false, error };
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

/* ---------- one entry, opened ---------- */
/* a record's id is the moment it was made on the till; very old ones may have a plain number */
const madeAt = (id, first) => (num(id) > 1e12 && num(id) < 1e14 ? num(id) : first ? +first.at : 0);
const SIDES = { owner: 'POS Admin', barista: 'Counter', waiter: 'Waiter' };
const whoWrote = (j) => /\(([^()]+)\)$/.exec(j.device || '')?.[1] || (j.device === 'Vendor rate' ? "the vendor's rate" : SIDES[j.role] || 'Till');

/** An expense or an advance: everything typed with it, when, and each change since. */
const recordEntry = async (outlet, kind, id) => {
  const [row, journal] = await Promise.all([Record.findOne({ outlet, kind, id }).lean(), Journal.find({ outlet, kind, id }).sort({ rev: 1 }).limit(50).lean()]);
  const d = row?.data;
  if (!d || d.deleted === true || d.deleted === 'true') return null;
  const first = journal[0];
  const item = num(d.s) ? (await Record.findOne({ outlet, kind: 'stock', id: String(d.s) }).select('data.name').lean())?.data?.name : '';
  const changes = journal.slice(1).map((j, i) => ({ at: +j.at, by: whoWrote(j), details: describe(kind, journal[i].data, j.data, { stock: new Map(), vendors: new Map() }).details })).filter((c) => c.details.length);
  return {
    at: madeAt(id, first), time: text(d.time, 30), day: row.day, by: text(d.by, 30) || (first ? whoWrote(first) : ''), side: first?.role === 'owner' ? 'admin' : 'counter',
    items: (Array.isArray(d.items) ? d.items : []).map((i) => ({ name: text(i?.n, 40), amount: num(i?.a) })),
    s: num(d.s), q: num(d.q), item: text(item, 60), supplier: text(d.sup, 40), scale: d.wsrc ? d.wsrc === 'scale' : null,
    type: d.type === 'run' ? 'run' : d.type === 'stock' ? 'stock' : '', line: text(d.line, 20), note: text(d.note, 160), changes,
  };
};

const PAID = [['Amount', (x) => x.amount, pkr], ['Paid on', (x) => x.day], ['From', (x) => x.from], ['To', (x) => x.to], ['Material', (x) => x.material], ['Quantity', (x) => `${x.qty} ${x.unit || ''}`.trim()],
  ['Method', (x) => METHODS[x.method]], ['Paid by', (x) => x.paidBy], ['Note', (x) => x.note]];
const paymentEntry = async (outlet, id) => {
  const r = await VendorPayment.findOne({ outlet, id, gone: false }).lean();
  if (!r) return null;
  const steps = [...(r.was || []), r]; // each `was` is what it said before a correction, with who corrected it
  return {
    at: +r.createdAt, time: '', day: r.day, by: r.enteredBy, side: 'admin', from: r.from, to: r.to, material: r.material, qty: r.qty, unit: r.unit, paidBy: r.paidBy, note: r.note,
    changes: (r.was || []).map((w, i) => ({ at: num(w.at), by: text(w.by, 40), details: diff(w, steps[i + 1], PAID) })).filter((c) => c.details.length),
  };
};

const entry = async (p = {}) => {
  const { device, error } = await owner(p);
  if (error) return { ok: false, error };
  const [, kind, id] = /^([emv])([\w-]{1,40})$/.exec(String(p.id || '')) || [];
  if (!id) return { ok: false, error: 'bad_request' };
  if (kind === 'm') {
    if (!device.can('pos.advance')) return { ok: false, error: 'not_allowed' };
    /* only advances and money for Sheraz are on this page, not the drawer's other cash moves */
    if (!(await Record.exists({ outlet: device.outlet, kind: 'moves', id, $or: [{ 'data.adv': { $gt: '' } }, { 'data.sir': true }] }))) return { ok: false, error: 'no_entry' };
  }
  const found = kind === 'v' ? await paymentEntry(device.outlet, id) : await recordEntry(device.outlet, kind === 'm' ? 'moves' : 'expenses', id);
  return found ? { ok: true, entry: found } : { ok: false, error: 'no_entry' };
};

module.exports = { list, entry };
