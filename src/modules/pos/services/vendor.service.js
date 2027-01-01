const Vendor = require('../models/Vendor');
const VendorPayment = require('../models/VendorPayment');
const Record = require('../models/Record');
const { findActiveDevice } = require('./auth.service');
const { applyChanges } = require('./apply.service');
const { withOutletLock } = require('../../../shared/utils/outletLock');
const { tillDid } = require('../../activity/record');
const { diff, pkr } = require('../../activity/tillWords');

/*
 * Vendors and what they were paid (1 Jan 2027). A vendor is added once; every payment after that goes under
 * it with the days and the material it was for. This is a book of its own: a payment here is not an expense
 * and does not touch the drawer, because the same material is often logged as an expense when it comes in.
 * It is kept out of pos_sync, so payments never reach the counter's tills. POS Admin sign-in only.
 *
 * A vendor with a limit brings its goods on credit. What is owed is always worked out, never stored: what was
 * owed on the first day, plus the stock that came in since (the till's own entries, so nobody types it twice),
 * less the payments. Stock paid with cash from the drawer was paid on the spot, so it is not owed. A delivery
 * removed or priced later is right at once, because there is no second copy.
 *
 * The counter only weighs the goods in. The vendor's rate prices them as they arrive, by writing the cost on that
 * same expense, so it is in the books once. A new rate never touches a delivery that already has its price.
 */
const DAY_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const isDay = (d) => DAY_RE.test(d) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;
const ID_RE = /^[a-zA-Z0-9-]{8,40}$/;
/* the Meat vendor (scripts/add-meat-vendor.js) is always there: nobody can remove it, the super admin neither */
const BUILT_IN = new Set(['vendor-meat']);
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
const VENDOR = [
  ['Name', (v) => v.name], ['Phone', (v) => v.phone], ['Supplies', (v) => v.supplies],
  ['Credit limit', (v) => v.limit || undefined, pkr], ['Remind from', (v) => v.warnAt || undefined, pkr],
  ['Owed at the start', (v) => (v.limit ? v.opening : undefined), pkr], ['Counted from', (v) => v.since || undefined],
  ['Stock items', (v) => (v.itemNames || []).join(', ') || undefined],
];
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

const vendorOut = (v) => ({
  id: v.id, name: v.name, phone: v.phone, supplies: v.supplies, addedBy: v.addedBy, addedAt: +v.createdAt,
  limit: v.limit || 0, warnAt: v.warnAt || 0, opening: v.opening || 0, since: v.since || '', items: v.items || [], rates: v.rates || [], fixed: BUILT_IN.has(v.id),
});

/* ---------- buying on credit ---------- */
const itemNames = async (outlet, ids) => {
  const rows = await Record.find({ outlet, kind: 'stock', id: { $in: (ids || []).map(String) } }).select('data.name').lean();
  return rows.map((r) => r.data.name);
};

/** The stock a credit vendor brought since its first day, newest first. `owed` is false for what the drawer paid. */
const deliveriesOf = async (outlet, v) => {
  if (!v.limit || !v.items?.length) return [];
  const rows = await Record.find({ outlet, kind: 'expenses', day: { $gte: v.since }, 'data.s': { $in: v.items }, 'data.deleted': { $ne: true } }).select('day data').lean();
  return rows
    .map(({ day, data: e }) => ({
      id: String(e.id), s: Number(e.s), q: Number(e.q) || 0, day, name: text(e.name, 80), amount: r2(Number(e.amount) || 0), by: text(e.by, 30), time: text(e.time, 30),
      owed: e.till === false, noPrice: !(Number(e.amount) > 0),
    }))
    .sort((a, b) => b.day.localeCompare(a.day) || Number(b.id) - Number(a.id));
};

/** What is owed to a credit vendor now; null for one that is not on credit. */
const creditOf = async (outlet, v, deliveries) => {
  if (!v.limit) return null;
  const [came, paid] = await Promise.all([
    deliveries || deliveriesOf(outlet, v),
    VendorPayment.aggregate([{ $match: { outlet, vendor: v.id, gone: false, day: { $gte: v.since } } }, { $group: { _id: null, n: { $sum: '$amount' } } }]),
  ]);
  const owing = came.filter((d) => d.owed);
  const brought = r2(owing.reduce((n, d) => n + d.amount, 0));
  const payments = r2(paid[0]?.n || 0);
  const owed = r2(v.opening + brought - payments);
  return { owed, brought, payments, noPrice: owing.filter((d) => d.noPrice).length, level: owed >= v.limit ? 'over' : owed >= v.warnAt ? 'warn' : '' };
};

/** Credit vendors that have reached their reminder: asked for when someone signs in. */
const due = async (p = {}) => {
  const { device, error } = await owner(p, 'pos.vendors');
  if (error) return { ok: false, error };
  const { outlet } = device;
  const rows = await Vendor.find({ outlet, gone: false, limit: { $gt: 0 } }).lean();
  const all = await Promise.all(rows.map(async (v) => ({ id: v.id, name: v.name, limit: v.limit, credit: await creditOf(outlet, v) })));
  return { ok: true, due: all.filter((v) => v.credit.level).sort((a, b) => b.credit.owed - a.credit.owed) };
};

/** The stock items that come on credit, for the tills: their form then starts without "paid from the till". */
const creditItems = async (outlet) => (await Vendor.find({ outlet, gone: false, limit: { $gt: 0 } }).select('items').lean()).flatMap((v) => v.items || []);

/* ---------- what the goods cost ---------- */
/** The same expense with its cost on it, as the till writes it. */
const withCost = (e, amount, u) => {
  const { np, ...rest } = e;
  return { ...rest, amount, items: [{ n: text(String(e.name).split(',')[0], 40), a: amount }], u };
};
const writeExpenses = (outlet, expenses, account = '') =>
  applyChanges({ changes: { expenses }, label: account ? 'Vendors' : 'Vendor rate', role: 'owner', outlet, account });

/** Prices what is waiting for its price at the vendors' rates; `ids` keeps it to those deliveries. Call it inside the outlet's lock. */
const priceArrivals = async (outlet, ids) => {
  const vendors = await Vendor.find({ outlet, gone: false, limit: { $gt: 0 }, 'rates.0': { $exists: true } }).lean();
  const out = [];
  for (const v of vendors) {
    const rates = new Map(v.rates.filter((r) => v.items.includes(r.s)).map((r) => [r.s, r]));
    const rows = await Record.find({
      outlet, kind: 'expenses', day: { $gte: v.since }, 'data.s': { $in: [...rates.keys()] }, 'data.np': true, 'data.till': false, 'data.deleted': { $ne: true },
      ...(ids ? { id: { $in: ids } } : {}),
    }).select('data').lean();
    for (const { data: e } of rows) {
      const r = rates.get(Number(e.s));
      const amount = Math.round((Number(e.q) * r.rate) / r.per);
      if (amount > 0 && !(Number(e.amount) > 0)) out.push(withCost(e, amount, Number(e.u || 0) + 1));
    }
  }
  for (let i = 0; i < out.length; i += 500) await writeExpenses(outlet, out.slice(i, i + 500));
  return out.length;
};

/** The rate of one of a vendor's goods: for what arrives from now on, and for what is still waiting for a price. */
const saveRate = async (p = {}) => {
  const { device, error } = await owner(p, 'pos.vendors.edit');
  if (error) return { ok: false, error };
  const { outlet } = device;
  const r = { s: Number(p.s), rate: r2(Number(p.rate)), per: Number(p.per), unit: text(p.unit, 12) };
  if (!(r.rate > 0 && r.rate <= 1e7)) return { ok: false, error: 'bad_rate' };
  if (![1, 1000].includes(r.per) || !r.unit) return { ok: false, error: 'bad_request' };
  return withOutletLock(outlet, async () => {
    const v = await Vendor.findOne({ outlet, id: String(p.vendor || ''), gone: false }).lean();
    if (!v) return { ok: false, error: 'no_vendor' };
    if (!v.limit || !v.items.includes(r.s)) return { ok: false, error: 'not_theirs' };
    const was = (v.rates || []).find((x) => x.s === r.s);
    await Vendor.updateOne({ _id: v._id }, { $set: { rates: [...(v.rates || []).filter((x) => x.s !== r.s), r] } });
    const priced = await priceArrivals(outlet);
    const say = (x) => `${pkr(x.rate)} per ${x.unit}`;
    const name = (await itemNames(outlet, [r.s]))[0];
    if (!was || say(was) !== say(r)) await log(device, `Set the rate of ${name || 'goods'} from ${v.name}, ${say(r)}`, diff(was, r, [['Rate', (x) => say(x)]]));
    return { ok: true, priced };
  });
};

/** One delivery priced or corrected by hand, and whether the drawer paid for it. The journal keeps who did it. */
const priceDelivery = async (p = {}) => {
  const { device, account, error } = await owner(p, 'pos.vendors.change');
  if (error) return { ok: false, error };
  const { outlet } = device;
  const amount = Math.round(Number(p.amount));
  if (!(amount > 0 && amount <= MAX_AMOUNT)) return { ok: false, error: 'bad_cost' };
  return withOutletLock(outlet, async () => {
    const v = await Vendor.findOne({ outlet, id: String(p.vendor || ''), gone: false, limit: { $gt: 0 } }).lean();
    if (!v) return { ok: false, error: 'no_vendor' };
    const row = await Record.findOne({ outlet, kind: 'expenses', id: String(p.id || ''), day: { $gte: v.since }, 'data.s': { $in: v.items }, 'data.deleted': { $ne: true } }).lean();
    if (!row) return { ok: false, error: 'no_delivery' };
    const e = withCost(row.data, amount, Math.max(Date.now(), Number(row.data.u || 0) + 1));
    if (typeof p.till === 'boolean') e.till = p.till;
    const { mine } = await writeExpenses(outlet, [e], account || device.account || '');
    return mine.length ? { ok: true } : { ok: false, error: 'bad_request' };
  });
};

const readCredit = async (p, outlet, id) => {
  const limit = r2(Number(p.limit) || 0);
  if (!limit) return { v: { limit: 0, warnAt: 0, opening: 0, since: '', items: [] } };
  const v = { limit, warnAt: r2(Number(p.warnAt) || 0), opening: r2(Number(p.opening) || 0), since: String(p.since || ''), items: [...new Set((Array.isArray(p.items) ? p.items : []).map(Number).filter((n) => n > 0))].slice(0, 60) };
  if (!(limit > 0 && limit <= MAX_AMOUNT)) return { error: 'bad_limit' };
  if (!(v.warnAt > 0 && v.warnAt <= limit)) return { error: 'bad_warn' };
  if (!(Math.abs(v.opening) <= MAX_AMOUNT)) return { error: 'bad_opening' };
  if (!isDay(v.since) || v.since > todayIso()) return { error: 'bad_since' };
  if (!v.items.length) return { error: 'no_items' };
  /* one delivery is owed to one vendor */
  if (await Vendor.exists({ outlet, gone: false, id: { $ne: id }, limit: { $gt: 0 }, items: { $in: v.items } })) return { error: 'item_taken' };
  return { v };
};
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
  const credit = new Map(await Promise.all(vendors.filter((v) => v.limit).map(async (v) => [v.id, await creditOf(outlet, v)])));
  return {
    ok: true,
    today: todayIso(),
    payers: payers.sort((a, b) => a.localeCompare(b)),
    vendors: vendors
      .map((v) => {
        const s = by.get(v.id);
        return { ...vendorOut(v), total: r2(s?.total || 0), count: s?.count || 0, last: s?.last || '', lastAmount: s?.lastAmount || 0, lastTo: s?.lastTo || '', credit: credit.get(v.id) || null };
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
  const deliveries = await deliveriesOf(device.outlet, vendor);
  return { ok: true, vendor: vendorOut(vendor), payments: rows.map(paymentOut), deliveries, credit: await creditOf(device.outlet, vendor, deliveries) };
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
  /* a page opened before credit existed does not know it, and must not switch it off */
  if (p.limit !== undefined) {
    const { v, error: wrong } = await readCredit(p, outlet, id);
    if (wrong) return { ok: false, error: wrong };
    Object.assign(set, v);
  }
  try {
    const row = await Vendor.findOneAndUpdate(
      { outlet, id, gone: false },
      { $set: set, $setOnInsert: { addedBy: by } },
      { upsert: true, returnDocument: 'after' }
    ).lean();
    const named = async (v) => v && { ...v, itemNames: await itemNames(outlet, v.items) };
    const details = diff(await named(was), await named(row), VENDOR);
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
  if (BUILT_IN.has(id)) return { ok: false, error: 'built_in' };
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

module.exports = { list, history, due, creditItems, priceArrivals, saveRate, priceDelivery, saveVendor, removeVendor, savePayment, removePayment };
