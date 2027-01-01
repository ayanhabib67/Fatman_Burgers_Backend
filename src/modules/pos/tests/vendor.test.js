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
  await Promise.all([Vendor, VendorPayment, Activity].map(async (m) => { await m.init(); await m.deleteMany({}); }));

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
  await vendors.saveVendor({ id: 'vendor-meat', name: 'Meat' });
  assert.ok((await vendors.removeVendor({ id: 'vendor-meat' })).ok);
  assert.ok((await vendors.saveVendor({ id: 'vendor-meat2', name: 'Meat' })).ok, 'the name is free again');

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

  const has = (role) => ROLES.find((r) => r.key === role).perms.includes('pos.vendors.pay');
  assert.deepStrictEqual([has('Partner'), has('Manager'), has('Counter')], [true, false, false]);

  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  console.log('vendor.test: all passed');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
