const Vendor = require('../models/Vendor');
const VendorPayment = require('../models/VendorPayment');
const { findActiveDevice } = require('./auth.service');
const { tillDid } = require('../../activity/record');
const { diff, pkr } = require('../../activity/tillWords');

/*
 * Vendors and what they were paid (1 Jan 2027). A vendor is added once; every payment after that goes under
 * it with the days and the material it was for. This is a book of its own: a payment here is not an expense
 * and does not touch the drawer, because the same material is often logged as an expense when it comes in.
 * It is kept out of pos_sync, so payments never reach the counter's tills. POS Admin sign-in only.
 */
const DAY_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const isDay = (d) => DAY_RE.test(d) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;
const ID_RE = /^[a-zA-Z0-9-]{8,40}$/;
const METHODS = ['Cash', 'Cheque', 'Transfer'];
const MAX_AMOUNT = 1e9;
const MAX_QTY = 1e7;
const TZ_MS = 5 * 3600000;
const FIELDS = ['amount', 'day', 'from', 'to', 'material', 'qty', 'unit', 'method', 'paidBy', 'note'];

const text = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const keyOf = (name) => name.toLowerCase();
const r2 = (n) => Math.round(n * 100) / 100;
/* the calendar day, not the till's business day: a payment made after midnight is dated by the calendar */
const todayIso = () => new Date(Date.now() + TZ_MS).toISOString().slice(0, 10);
const NAMES = { Cash: 'By cash', Cheque: 'By cheque', Transfer: 'By account transfer' };

/* the lines on the super admin's Activity page */
const VENDOR = [['Name', (v) => v.name], ['Phone', (v) => v.phone], ['Supplies', (v) => v.supplies]];
const PAYMENT = [
  ['Amount', (r) => r.amount, pkr],
  ['Paid on', (r) => r.day],
  ['For the days', (r) => `${r.from} to ${r.to}`],
  ['Material', (r) => r.material],
  ['Quantity', (r) => `${r.qty} ${r.unit}`.trim()],
  ['Method', (r) => NAMES[r.method]],
  ['Paid by', (r) => r.paidBy],
  ['Note', (r) => r.note],
];
const log = (device, text, details = [], bad = false) => tillDid(device, { area: 'money', text, details, bad });
const vendorName = async (outlet, id) => (await Vendor.findOne({ outlet, id }).select('name').lean())?.name || 'a vendor';

const pick = (row) => Object.fromEntries(FIELDS.map((k) => [k, row[k]]));

const owner = async (p, ...keys) => {
  const device = await findActiveDevice(p.token);
  if (!device) return { error: 'auth' };
  if (device.role !== 'owner') return { error: 'owner_only' };
  if (!device.can(...keys)) return { error: 'not_allowed' };
  return { device, by: device.rights?.name || 'Owner', account: device.rights?.id || '' };
};

const vendorOut = (v) => ({ id: v.id, name: v.name, phone: v.phone, supplies: v.supplies, addedBy: v.addedBy, addedAt: +v.createdAt });
const paymentOut = (r) => ({
  id: r.id, vendor: r.vendor, ...pick(r), enteredBy: r.enteredBy, enteredAt: +r.createdAt,
  editedBy: r.editedBy || '', editedAt: r.editedAt ? +r.editedAt : 0,
});

/** Every vendor with its totals, and the names already used for "paid by". */
const list = async (p = {}) => {
  const { device, error } = await owner(p, 'pos.vendors');
  if (error) return { ok: false, error };
  const { outlet } = device;
  const [vendors, sums, payers] = await Promise.all([
    Vendor.find({ outlet, gone: false }).lean(),
    VendorPayment.aggregate([
      { $match: { outlet, gone: false } },
      { $sort: { day: -1, createdAt: -1 } },
      { $group: { _id: '$vendor', total: { $sum: '$amount' }, count: { $sum: 1 }, last: { $first: '$day' }, lastAmount: { $first: '$amount' }, lastTo: { $first: '$to' } } },
    ]),
    VendorPayment.distinct('paidBy', { outlet, gone: false }),
  ]);
  const by = new Map(sums.map((s) => [s._id, s]));
  return {
    ok: true,
    today: todayIso(),
    payers: payers.sort((a, b) => a.localeCompare(b)),
    vendors: vendors
      .map((v) => {
        const s = by.get(v.id);
        return { ...vendorOut(v), total: r2(s?.total || 0), count: s?.count || 0, last: s?.last || '', lastAmount: s?.lastAmount || 0, lastTo: s?.lastTo || '' };
      })
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
};

/** One vendor's whole history, newest payment first. */
const history = async (p = {}) => {
  const { device, error } = await owner(p, 'pos.vendors');
  if (error) return { ok: false, error };
  const vendor = await Vendor.findOne({ outlet: device.outlet, id: String(p.vendor || ''), gone: false }).lean();
  if (!vendor) return { ok: false, error: 'no_vendor' };
  const rows = await VendorPayment.find({ outlet: device.outlet, vendor: vendor.id, gone: false }).sort({ day: -1, createdAt: -1 }).lean();
  return { ok: true, vendor: vendorOut(vendor), payments: rows.map(paymentOut) };
};

const saveVendor = async (p = {}) => {
  const { device, by, error } = await owner(p, 'pos.vendors.edit');
  if (error) return { ok: false, error };
  const id = String(p.id || '');
  if (!ID_RE.test(id)) return { ok: false, error: 'bad_request' };
  const name = text(p.name, 60);
  if (!name) return { ok: false, error: 'no_name' };
  const { outlet } = device;
  const set = { name, nameKey: keyOf(name), phone: text(p.phone, 30), supplies: text(p.supplies, 80) };
  const was = await Vendor.findOne({ outlet, id }).lean();
  if (was?.gone) return { ok: false, error: 'no_vendor' };
  try {
    const row = await Vendor.findOneAndUpdate(
      { outlet, id, gone: false },
      { $set: set, $setOnInsert: { addedBy: by } },
      { upsert: true, returnDocument: 'after' }
    ).lean();
    const details = diff(was, row, VENDOR);
    if (details.length) await log(device, was ? `Changed vendor ${row.name}` : `Added vendor ${row.name}`, details);
    return { ok: true, vendor: vendorOut(row) };
  } catch (e) {
    if (e?.code === 11000) return { ok: false, error: 'exists' };
    throw e;
  }
};

/** Only a vendor nothing was paid to can go: the others hold the history. */
const removeVendor = async (p = {}) => {
  const { device, error } = await owner(p, 'pos.vendors.edit');
  if (error) return { ok: false, error };
  const { outlet } = device;
  const id = String(p.id || '');
  if (await VendorPayment.exists({ outlet, vendor: id, gone: false })) return { ok: false, error: 'has_payments' };
  const row = await Vendor.findOneAndUpdate({ outlet, id, gone: false }, { $set: { gone: true } }).lean();
  if (!row) return { ok: false, error: 'no_vendor' };
  await log(device, `Removed vendor ${row.name}`, [], true);
  return { ok: true };
};

const readPayment = (p) => {
  const amount = r2(Number(p.amount));
  const qty = Math.round(Number(p.qty) * 1000) / 1000;
  const v = {
    amount, qty,
    day: String(p.day || ''), from: String(p.from || ''), to: String(p.to || ''),
    material: text(p.material, 120), unit: text(p.unit, 20), method: String(p.method || ''),
    paidBy: text(p.paidBy, 60), note: text(p.note, 160),
  };
  if (!(amount > 0 && amount <= MAX_AMOUNT)) return { error: 'bad_amount' };
  if (!isDay(v.day) || v.day > todayIso()) return { error: 'bad_day' };
  if (!isDay(v.from) || !isDay(v.to) || v.from > v.to) return { error: 'bad_period' };
  if (!v.material) return { error: 'no_material' };
  if (!(qty > 0 && qty <= MAX_QTY)) return { error: 'bad_qty' };
  if (!METHODS.includes(v.method)) return { error: 'bad_method' };
  if (!v.paidBy) return { error: 'no_payer' };
  return { v };
};

/** A new payment, or a correction of one already entered (`edit: true`). */
const savePayment = async (p = {}) => {
  const edit = p.edit === true;
  const { device, by, account, error } = await owner(p, edit ? 'pos.vendors.change' : 'pos.vendors.pay');
  if (error) return { ok: false, error };
  const { outlet } = device;
  const id = String(p.id || '');
  if (!ID_RE.test(id)) return { ok: false, error: 'bad_request' };
  const { v, error: wrong } = readPayment(p);
  if (wrong) return { ok: false, error: wrong };

  if (edit) {
    const was = await VendorPayment.findOne({ outlet, id, gone: false }).lean();
    if (!was) return { ok: false, error: 'no_payment' };
    const row = await VendorPayment.findOneAndUpdate(
      { outlet, id, gone: false },
      { $set: { ...v, editedBy: by, editedAt: new Date() }, $push: { was: { ...pick(was), by, at: Date.now() } } },
      { returnDocument: 'after' }
    ).lean();
    if (!row) return { ok: false, error: 'no_payment' };
    const details = diff(was, row, PAYMENT);
    if (details.length) await log(device, `Corrected a payment to ${await vendorName(outlet, row.vendor)}, ${pkr(row.amount)}`, details);
    return { ok: true, payment: paymentOut(row) };
  }

  const vendor = String(p.vendor || '');
  if (!(await Vendor.exists({ outlet, id: vendor, gone: false }))) return { ok: false, error: 'no_vendor' };
  try {
    const row = await VendorPayment.create({ outlet, id, vendor, ...v, enteredBy: by, account });
    await log(device, `Paid vendor ${await vendorName(outlet, vendor)}, ${pkr(row.amount)}`, diff(null, row, PAYMENT));
    return { ok: true, payment: paymentOut(row) };
  } catch (e) {
    /* the same save sent again after a lost answer: it is already in */
    if (e?.code !== 11000) throw e;
    const row = await VendorPayment.findOne({ outlet, id, vendor, gone: false }).lean();
    return row ? { ok: true, payment: paymentOut(row) } : { ok: false, error: 'bad_request' };
  }
};

const removePayment = async (p = {}) => {
  const { device, by, error } = await owner(p, 'pos.vendors.change');
  if (error) return { ok: false, error };
  const row = await VendorPayment.findOneAndUpdate(
    { outlet: device.outlet, id: String(p.id || ''), gone: false },
    { $set: { gone: true, editedBy: by, editedAt: new Date() } }
  ).lean();
  if (!row) return { ok: false, error: 'no_payment' };
  await log(device, `Removed a payment to ${await vendorName(device.outlet, row.vendor)}, ${pkr(row.amount)}`, diff(null, row, PAYMENT), true);
  return { ok: true };
};

module.exports = { list, history, saveVendor, removeVendor, savePayment, removePayment };
