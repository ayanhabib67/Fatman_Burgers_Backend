/**
 * Vendors and their payments, against a throwaway database (no external test runner).
 *   MONGODB_URI=mongodb://127.0.0.1:27017/fatman_vendor_test node src/modules/pos/tests/vendor.test.js
 * It empties its own collections, so it refuses a database whose name does not end in _test.
 */
const assert = require('assert');
const mongoose = require('mongoose');

const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/fatman_vendor_test';
if (!/_test$/.test(new URL(uri).pathname)) throw new Error('Give a database whose name ends in _test');

/* who is asking: stands in for the sign-in */
let device = null;
const auth = require('../services/auth.service');
auth.findActiveDevice = async () => device;
const Vendor = require('../models/Vendor');
const VendorPayment = require('../models/VendorPayment');
const Record = require('../models/Record');
const Counter = require('../models/Counter');
const Journal = require('../models/Journal');
const { applyChanges } = require('../services/apply.service');
const Activity = require('../../activity/Activity');
const vendors = require('../services/vendor.service');
const { ROLES } = require('../../access/catalogue');

const as = (name, perms, role = 'owner') => {
  device = { outlet: 'fatman', role, account: name, rights: { id: name, name }, can: (...k) => k.some((x) => perms.includes(x)) };
};
const ALL = ['pos.vendors', 'pos.vendors.edit', 'pos.vendors.pay', 'pos.vendors.change'];
const gas = 'vendor-gas-1';
const pay = (over) => ({
  id: 'pay-0001', vendor: gas, amount: 1000000, day: '2026-12-15', from: '2026-12-01', to: '2026-12-15',
  material: 'Gas cylinders', qty: 40, unit: 'cylinders', method: 'Cheque', paidBy: 'Farooq', note: 'Cheque 123', ...over,
});

(async () => {
  await mongoose.connect(uri);
  await Promise.all([Vendor, VendorPayment, Record, Journal, Activity].map(async (m) => { await m.init(); await m.deleteMany({}); }));

  device = null;
  assert.strictEqual((await vendors.list({})).error, 'auth');
  as('Till', ALL, 'barista');
  assert.strictEqual((await vendors.list({})).error, 'owner_only');
  as('Manager', ['pos.today']);
  assert.strictEqual((await vendors.list({})).error, 'not_allowed');
  as('Reader', ['pos.vendors']);
  for (const call of [vendors.saveVendor, vendors.removeVendor, vendors.savePayment, vendors.removePayment]) assert.strictEqual((await call({})).error, 'not_allowed');
  as('Clerk', ['pos.vendors', 'pos.vendors.pay']);
  assert.strictEqual((await vendors.savePayment(pay({ edit: true }))).error, 'not_allowed', 'correcting is its own right');

  /* a vendor is added once */
  as('Siraj', ALL);
  assert.ok((await vendors.saveVendor({ id: gas, name: ' Gas  cylinder wala ', supplies: 'Gas cylinders' })).ok);
  assert.strictEqual((await vendors.saveVendor({ id: 'vendor-gas-2', name: 'GAS CYLINDER WALA' })).error, 'exists');
  assert.strictEqual((await vendors.saveVendor({ id: 'vendor-gas-3', name: '  ' })).error, 'no_name');

  /* what is wrong is refused */
  for (const [over, error] of [
    [{ amount: 0 }, 'bad_amount'], [{ amount: 'x' }, 'bad_amount'], [{ day: '2099-01-01' }, 'bad_day'], [{ day: '2026-02-30' }, 'bad_day'],
    [{ from: '2026-12-16' }, 'bad_period'], [{ to: '' }, 'bad_period'], [{ material: ' ' }, 'no_material'], [{ qty: 0 }, 'bad_qty'],
    [{ method: 'Card' }, 'bad_method'], [{ paidBy: '' }, 'no_payer'], [{ vendor: 'nobody-here' }, 'no_vendor'],
  ]) assert.strictEqual((await vendors.savePayment(pay(over))).error, error, JSON.stringify(over));

  /* one save sent twice is one payment; the history is by date, newest first */
  assert.ok((await vendors.savePayment(pay())).ok);
  assert.ok((await vendors.savePayment(pay())).ok);
  await vendors.savePayment(pay({ id: 'pay-0003', day: '2026-12-31', from: '2026-12-16', to: '2026-12-31', amount: 900000.5, method: 'Transfer' }));
  await vendors.savePayment(pay({ id: 'pay-0002', day: '2026-12-20', amount: 5000, method: 'Cash' }));
  let h = await vendors.history({ vendor: gas });
  assert.deepStrictEqual(h.payments.map((r) => r.day), ['2026-12-31', '2026-12-20', '2026-12-15']);
  assert.strictEqual(h.payments[2].enteredBy, 'Siraj');
  let v = (await vendors.list({})).vendors[0];
  assert.deepStrictEqual([v.name, v.total, v.count, v.last], ['Gas cylinder wala', 1905000.5, 3, '2026-12-31']);

  /* a correction keeps what it was and who entered it */
  as('Farooq', ALL);
  assert.ok((await vendors.savePayment(pay({ edit: true, amount: 950000 }))).ok);
  const row = await VendorPayment.findOne({ id: 'pay-0001' }).lean();
  assert.deepStrictEqual([row.amount, row.enteredBy, row.editedBy, row.was[0].amount], [950000, 'Siraj', 'Farooq', 1000000]);

  /* removing */
  assert.strictEqual((await vendors.removeVendor({ id: gas })).error, 'has_payments');
  assert.ok((await vendors.removePayment({ id: 'pay-0002' })).ok);
  assert.strictEqual((await vendors.removePayment({ id: 'pay-0002' })).error, 'no_payment');
  assert.strictEqual((await vendors.savePayment(pay({ id: 'pay-0002' }))).error, 'bad_request', 'a removed payment does not come back');
  h = await vendors.history({ vendor: gas });
  assert.strictEqual(h.payments.length, 2);
  await vendors.saveVendor({ id: 'vendor-veal', name: 'Meat' });
  assert.ok((await vendors.removeVendor({ id: 'vendor-veal' })).ok);
  assert.ok((await vendors.saveVendor({ id: 'vendor-meat2', name: 'Meat' })).ok, 'the name is free again');

  /* the built-in Meat vendor stays, whoever asks, and can still be edited */
  await Vendor.create({ outlet: 'fatman', id: 'vendor-meat', name: 'Mutton', nameKey: 'mutton' });
  assert.strictEqual((await vendors.removeVendor({ id: 'vendor-meat' })).error, 'built_in');
  assert.ok((await vendors.list({})).vendors.find((x) => x.id === 'vendor-meat').fixed);
  await Vendor.deleteOne({ id: 'vendor-meat' });

  /* one line for the super admin for each thing done, and none for the save sent twice */
  const lines = (await Activity.find({}).sort({ _id: 1 }).lean()).map((l) => `${l.name}: ${l.text}`);
  assert.deepStrictEqual(lines, [
    'Siraj: Added vendor Gas cylinder wala',
    'Siraj: Paid vendor Gas cylinder wala, PKR 1,000,000',
    'Siraj: Paid vendor Gas cylinder wala, PKR 900,000.5',
    'Siraj: Paid vendor Gas cylinder wala, PKR 5,000',
    'Farooq: Corrected a payment to Gas cylinder wala, PKR 950,000',
    'Farooq: Removed a payment to Gas cylinder wala, PKR 5,000',
    'Farooq: Added vendor Meat',
    'Farooq: Removed vendor Meat',
    'Farooq: Added vendor Meat',
  ]);

  /* on credit: the till's own stock entries add to what is owed, payments bring it down */
  const meat = { id: 'vendor-beef', name: 'Beef', limit: 500000, warnAt: 400000, opening: 100000, since: '2026-12-01', items: [202] };
  for (const [over, error] of [
    [{ limit: -5 }, 'bad_limit'], [{ warnAt: 600000 }, 'bad_warn'], [{ warnAt: 0 }, 'bad_warn'], [{ since: '2099-01-01' }, 'bad_since'], [{ items: [] }, 'no_items'],
  ]) assert.strictEqual((await vendors.saveVendor({ ...meat, ...over })).error, error, JSON.stringify(over));
  assert.ok((await vendors.saveVendor(meat)).ok);
  assert.strictEqual((await vendors.saveVendor({ ...meat, id: 'vendor-beef2', name: 'Beef two' })).error, 'item_taken');
  assert.deepStrictEqual(await vendors.creditItems('fatman'), [202]);
  let rev = 0;
  const came = (id, over) => {
    const data = { id, s: 202, q: 10000, name: 'Beef mince, 10 kg', amount: 150000, iso: '2026-12-10', till: false, ...over };
    return Record.findOneAndUpdate({ outlet: 'fatman', kind: 'expenses', id: String(id) }, { $set: { u: 1, rev: (rev += 1), day: data.iso, data } }, { upsert: true });
  };
  const owed = async () => (await vendors.history({ vendor: 'vendor-beef' })).credit;
  await came(1);
  await came(2, { till: true }); // paid from the drawer
  await came(3, { till: undefined }); // an old entry: from the drawer too
  await came(4, { iso: '2026-11-30' }); // before the first day: in the opening
  await came(5, { s: 209 }); // not theirs
  await came(6, { amount: 0, np: true }); // the bill has not come
  assert.deepStrictEqual(await owed(), { owed: 250000, brought: 150000, payments: 0, noPrice: 1, level: '' });
  assert.deepStrictEqual((await vendors.due({})).due, []);
  await came(6, { amount: 150000 }); // priced later: exactly at the reminder
  assert.strictEqual((await owed()).level, 'warn');
  const d = (await vendors.due({})).due;
  assert.deepStrictEqual([d.length, d[0].name, d[0].credit.owed, d[0].limit], [1, 'Beef', 400000, 500000]);
  await came(7, { amount: 100000 });
  assert.strictEqual((await owed()).level, 'over');
  await came(7, { amount: 100000, deleted: true });
  assert.strictEqual((await owed()).owed, 400000);
  await vendors.savePayment(pay({ id: 'pay-beef-0', vendor: 'vendor-beef', amount: 70000, day: '2026-11-29', from: '2026-11-01', to: '2026-11-29' })); // before the first day
  assert.strictEqual((await owed()).owed, 400000);
  await vendors.savePayment(pay({ id: 'pay-beef-1', vendor: 'vendor-beef', amount: 300000 }));
  assert.deepStrictEqual(await owed(), { owed: 100000, brought: 300000, payments: 300000, noPrice: 0, level: '' });
  assert.deepStrictEqual((await vendors.due({})).due, []);
  assert.ok((await vendors.saveVendor({ id: 'vendor-beef', name: 'Beef' })).ok);
  assert.strictEqual((await owed()).owed, 100000, 'an older page does not switch credit off');

  /* the counter only weighs it in: the rate prices it, on the same expense, and older amounts stay */
  const at = async (id) => (await Record.findOne({ kind: 'expenses', id: String(id) }).lean()).data;
  await Counter.updateOne({ key: 'journal_rev' }, { $set: { value: 1000 } }, { upsert: true });
  const weighed = (id, over) => came(id, { amount: 0, np: true, u: 1, date: '', time: '', by: 'Nayab', ...over });
  await weighed(20);
  await weighed(21, { till: true }); // from the drawer: the rate leaves it alone
  await vendors.priceArrivals('fatman', ['20']);
  assert.strictEqual((await at(20)).np, true, 'no rate, no price');
  const rate = { vendor: 'vendor-beef', s: 202, rate: 1500, per: 1000, unit: 'kg' };
  for (const [over, error] of [[{ rate: 0 }, 'bad_rate'], [{ per: 7 }, 'bad_request'], [{ s: 209 }, 'not_theirs'], [{ vendor: 'nobody-here' }, 'no_vendor']]) assert.strictEqual((await vendors.saveRate({ ...rate, ...over })).error, error);
  assert.deepStrictEqual(await vendors.saveRate(rate), { ok: true, priced: 1 });
  let e = await at(20);
  assert.deepStrictEqual([e.amount, e.np, e.items, e.till, e.by], [15000, undefined, [{ n: 'Beef mince', a: 15000 }], false, 'Nayab']);
  assert.strictEqual((await at(21)).np, true);
  assert.strictEqual((await owed()).owed, 115000);
  await vendors.saveRate({ ...rate, rate: 1600 });
  assert.strictEqual((await at(20)).amount, 15000, 'a new rate is for later deliveries');
  await weighed(22, { q: 10237 });
  assert.strictEqual(await vendors.priceArrivals('fatman', ['22']), 1);
  assert.strictEqual(await vendors.priceArrivals('fatman', ['22']), 0, 'once');
  assert.strictEqual((await at(22)).amount, 16379);
  /* one delivery by hand, and a wrong drawer tick put right */
  const cost = { vendor: 'vendor-beef', id: '21', amount: 14000, till: false };
  assert.strictEqual((await vendors.priceDelivery({ ...cost, amount: 0 })).error, 'bad_cost');
  assert.strictEqual((await vendors.priceDelivery({ ...cost, id: '5' })).error, 'no_delivery', 'not their goods');
  assert.ok((await vendors.priceDelivery(cost)).ok);
  e = await at(21);
  assert.deepStrictEqual([e.amount, e.till, e.np], [14000, false, undefined]);
  assert.strictEqual((await owed()).owed, 145379);

  /* all the money going out: each entry in one group, goods on account outside the total until they are paid */
  const spending = require('../services/spending.service');
  await Promise.all([Record.deleteMany({}), Journal.deleteMany({}), VendorPayment.deleteMany({})]);
  const wrote = (role, kind, r) => applyChanges({ changes: { [kind]: [{ u: 5, iso: '2026-12-10', date: '', time: '', by: 'Nayab', ...r }] }, label: 'Chrome (Siraj)', account: role === 'owner' ? 'a1' : '', role, outlet: 'fatman' });
  await wrote('barista', 'expenses', { id: 31, name: 'Pickles', amount: 500, till: true });
  await wrote('owner', 'expenses', { id: 32, name: 'Rent', amount: 90000, by: undefined, till: false });
  await wrote('barista', 'expenses', { id: 33, name: 'Beef mince, 10 kg', amount: 15000, till: false, s: 202, q: 10000 });
  await wrote('owner', 'expenses', { id: 33, u: 6, name: 'Beef mince, 10 kg', amount: 16000, till: false, s: 202, q: 10000 });
  await wrote('barista', 'expenses', { id: 34, name: 'Mince from the shop', amount: 2000, till: true, s: 202, q: 1000 });
  await wrote('barista', 'expenses', { id: 35, name: 'Mistake', amount: 7, till: true, deleted: true });
  await wrote('barista', 'expenses', { id: 36, name: 'Another month', amount: 9, till: true, iso: '2026-11-10' });
  await wrote('barista', 'moves', { id: 37, amount: -3000, reason: 'Advance: Ali', adv: 'Ali' });
  await wrote('barista', 'moves', { id: 38, amount: -8000, reason: 'To the bank' });
  await vendors.savePayment(pay({ id: 'pay-beef-9', vendor: 'vendor-beef', amount: 10000, day: '2026-12-12', from: '2026-12-10', to: '2026-12-12' }));
  const dates = { from: '2026-12-01', to: '2026-12-31' };
  let m = await spending.list(dates);
  const t = (x) => Object.fromEntries(Object.entries(x.totals).map(([k, v]) => [k, v.amount]));
  assert.deepStrictEqual(t(m), { counter: 2500, admin: 90000, vendor: 10000, account: 16000, out: 102500 });
  assert.strictEqual(m.rows.find((r) => r.id === 'e33').side, 'counter', 'priced by the admin, still entered at the counter');
  assert.strictEqual(m.rows[0].name, 'Beef');
  assert.strictEqual(m.rows.find((r) => r.id === 'e32').by, 'Siraj', 'who was signed in');
  assert.strictEqual(m.advances, false);
  /* one entry opened: who, when, and what changed since */
  let one = (await spending.entry({ id: 'e33' })).entry;
  assert.deepStrictEqual([one.by, one.side, one.s, one.q, one.changes.length], ['Nayab', 'counter', 202, 10000, 1]);
  assert.ok(one.at > 1e12, 'the time it reached the server when the id is not a time');
  assert.deepStrictEqual([one.changes[0].by, one.changes[0].details[0]], ['Siraj', { k: 'Amount', from: 'PKR 15,000', to: 'PKR 16,000' }]);
  await vendors.savePayment(pay({ id: 'pay-beef-9', edit: true, vendor: 'vendor-beef', amount: 10000, day: '2026-12-12', from: '2026-12-10', to: '2026-12-12', note: 'Receipt 7' }));
  one = (await spending.entry({ id: 'vpay-beef-9' })).entry;
  assert.deepStrictEqual([one.material, one.note, one.changes.length, one.changes[0].details], ['Gas cylinders', 'Receipt 7', 1, [{ k: 'Note', from: 'Cheque 123', to: 'Receipt 7' }]]);
  for (const [id, error] of [['m37', 'not_allowed'], ['e35', 'no_entry'], ['e99', 'no_entry'], ['x1', 'bad_request']]) assert.strictEqual((await spending.entry({ id })).error, error, id);
  as('Farooq', [...ALL, 'pos.advance']);
  assert.ok((await spending.entry({ id: 'm37' })).ok);
  assert.strictEqual((await spending.entry({ id: 'm38' })).error, 'no_entry', 'other cash moves are not on this page');
  m = await spending.list(dates);
  assert.deepStrictEqual([m.totals.counter.amount, m.totals.out.amount, m.rows.length], [5500, 105500, 6]);
  for (const [d, error] of [[{ from: '2026-12-31', to: '2026-12-01' }, 'bad_dates'], [{ from: '2026-01-01', to: '2026-12-31' }, 'too_long'], [{}, 'bad_dates']]) assert.strictEqual((await spending.list(d)).error, error);
  as('Manager', ['pos.today']);
  assert.strictEqual((await spending.list(dates)).error, 'not_allowed');
  assert.strictEqual((await spending.entry({ id: 'e31' })).error, 'not_allowed');

  as('Clerk', ['pos.vendors', 'pos.vendors.pay']);
  for (const call of [vendors.saveRate, vendors.priceDelivery]) assert.strictEqual((await call({})).error, 'not_allowed');

  as('Manager', ['pos.today']);
  assert.strictEqual((await vendors.due({})).error, 'not_allowed');

  const has = (role) => ROLES.find((r) => r.key === role).perms.includes('pos.vendors.pay');
  assert.deepStrictEqual([has('Partner'), has('Manager'), has('Counter')], [true, false, false]);

  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  console.log('vendor.test: all passed');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
