/**
 * Checks on the sales report's sums and files (no database, no external test runner).
 */
const assert = require('assert');
const { buildFigures } = require('../report/figures');
const { reportPdf } = require('../report/pdf');
const { reportXlsx } = require('../report/xlsx');
const { cleanPerms, ROLES } = require('../../access/catalogue');

const og = { n: 'OG Smash Single', c: 'Burgers', p: 1000, q: 2 };
const fries = { n: 'Salted Fries', c: 'Fries', p: 500, q: 1 };
const orders = [
  /* card, 10% off by hand, tax 8% on the price before discount */
  { id: 1, no: 1, day: '2026-12-01', payment: 'Card', customer: 'Ali', by: 'Atif', svc: 'Dine in', items: [og, fries], discount: 250, discountPct: 10, tax: { rate: 8, sale: 2500, tax: 200 }, total: 2450 },
  /* a deal with things inside, and an add-on on a burger; the same customer in other letters */
  {
    id: 2, no: 2, day: '2026-12-01', payment: 'Cash', customer: 'ALI', by: 'Arman', svc: 'Takeaway',
    items: [
      { n: 'Meal Deal', c: 'Deals', p: 3000, q: 1, parts: [{ c: 'Burgers', n: 'Oklahoma Smash Single', q: 2 }, { c: 'Fries', n: 'Salted Fries', q: 1 }] },
      { n: 'OG Smash Double', c: 'Burgers', p: 1950, bp: 1600, q: 1, mods: [{ n: 'Extra Patty', p: 350 }] },
    ],
    discount: 495, discountPct: 10, tax: { rate: 15, sale: 4950, tax: 742.5 }, total: 5197.5,
  },
  /* one OG taken off order 1 after it was paid: money back, and the discount on it too */
  { id: 3, no: 3, day: '2026-12-02', payment: 'Card', customer: 'Ali', adj: { of: 1, no: 1 }, items: [{ ...og, p: -1000, q: 1, cancel: true }], discount: -100, discountPct: 10, tax: { rate: 8, sale: -1000, tax: -80 }, total: -980 },
  /* made again for free: no money, not an order, not sold */
  { id: 4, no: 4, day: '2026-12-02', payment: 'Cash', customer: 'Ali', remake: { of: 1, no: 1 }, items: [{ ...og, p: 0, q: 1 }], discount: 0, total: 0 },
  { id: 5, no: 5, day: '2026-12-02', payment: 'Credit', customer: '=1+1', items: [fries, { ...fries, p: 0, free: true }], discount: 0, total: 500 },
  /* a bank card deal, not paid yet */
  { id: 6, no: 6, day: '2026-12-03', payment: 'Unpaid', customer: 'عائشہ', deal: { bank: 'HBL', card: 'VISA', pct: 30 }, items: [og], discount: 600, discountPct: 30, tax: { rate: 8, sale: 2000, tax: 160 }, total: 1560 },
];
const expenses = [
  { id: 7, day: '2026-12-01', name: 'old style', amount: 300 },
  { id: 8, day: '2026-12-02', name: 'nice mart', amount: 1000, till: false, by: 'Atif', items: [{ n: 'oil', a: 600 }, { n: 'pickle', a: 350 }] },
];

const run = async () => {
  const f = buildFigures({ from: '2026-12-01', to: '2026-12-04', orders, expenses, openDay: '2026-12-04' });
  const t = f.totals;
  assert.deepStrictEqual(
    [t.menu, t.discount, t.net, t.tax, t.total, t.expenses, t.orders, t.changes, t.remakes],
    [8950, 1245, 7705, 1022.5, 8727.5, 1300, 4, 1, 1]
  );
  assert.strictEqual(t.menu - t.discount + t.tax, t.total, 'menu price less discount plus tax is the total');

  const add = (list, k) => Math.round(list.reduce((n, x) => n + x[k], 0) * 100) / 100;
  for (const k of ['orders', 'menu', 'discount', 'net', 'tax', 'total', 'expenses']) assert.strictEqual(add(f.daily, k), t[k], `days: ${k}`);
  for (const k of ['orders', 'menu', 'discount', 'net', 'tax', 'total']) assert.strictEqual(add(f.payments, k), t[k], `payments: ${k}`);
  assert.strictEqual(add(f.categories, 'total'), t.total);
  assert.strictEqual(add(f.services, 'total'), t.total);
  assert.strictEqual(add(f.items.groups, 'amount'), t.menu);
  assert.strictEqual(add(f.items.groups, 'discount'), t.discount);
  assert.strictEqual(add(f.discounts.list, 'discount'), t.discount);
  assert.strictEqual(add(f.discounts.byCustomer, 'discount'), t.discount);
  assert.strictEqual(add(f.discounts.byKind, 'discount'), t.discount);
  assert.strictEqual(add(f.expenses, 'amount'), t.expenses);
  assert.strictEqual(f.daily.length, 4);
  assert.strictEqual(f.salesDays, 3);
  assert.strictEqual(f.openDay, '2026-12-04');
  assert.deepStrictEqual(f.payments.find((p) => p.key === 'Card').rates, [8]);

  const items = Object.fromEntries(f.items.groups.flatMap((g) => g.items).map((i) => [i.name, [i.alone, i.inDeals]]));
  assert.deepStrictEqual(items, {
    'Meal Deal': [1, 0],
    'OG Smash Single': [3, 0], // 2 + 2, one taken off, the remake left out
    'OG Smash Double': [1, 0],
    'Oklahoma Smash Single': [0, 2],
    'Salted Fries': [3, 1],
  });
  assert.strictEqual(f.items.units, add(f.categories, 'units'));
  assert.deepStrictEqual(f.items.kinds.find((k) => k.name === 'OG Smash'), { name: 'OG Smash', single: 3, double: 1, inDeals: 0 });
  assert.deepStrictEqual(f.items.addons, [{ name: 'Extra Patty', units: 1, amount: 350 }]);

  assert.deepStrictEqual(f.discounts.byCustomer.map((c) => [c.customer, c.orders, c.discount]), [['Ali', 3, 645], ['عائشہ', 1, 600]]);
  assert.strictEqual(f.discounts.list.at(-1).kind, 'HBL card deal');
  assert.deepStrictEqual(f.expenses.map((e) => [e.name, e.amount, e.till]), [
    ['old style', 300, true], ['oil', 600, false], ['pickle', 350, false], ['nice mart (rest of the receipt)', 50, false],
  ]);

  /* the report is given by hand, never by a role */
  assert.ok(ROLES.every((r) => !r.perms.includes('pos.reports')));
  assert.deepStrictEqual(cleanPerms(['pos.reports']), ['pos.reports']);

  /* a website delivery: the fee is money taken, without tax and without an item */
  const web = { id: 9, no: 9, day: '2026-12-04', payment: 'Cash', customer: 'Sara', svc: 'Delivery', items: [og], discount: 0, tax: { rate: 15, sale: 2000, tax: 300 }, fee: 150, total: 2450 };
  const w = buildFigures({ from: '2026-12-04', to: '2026-12-04', orders: [web], expenses: [] });
  assert.deepStrictEqual([w.totals.menu, w.totals.fees, w.totals.net, w.totals.tax, w.totals.total], [2000, 150, 2150, 300, 2450]);
  assert.strictEqual(t.fees, 0);

  const empty = buildFigures({ from: '2026-12-01', to: '2026-12-01', orders: [], expenses: [] });
  for (const figures of [f, w, empty]) {
    Object.assign(figures, { voided: 1, madeAt: Date.UTC(2026, 11, 4, 15) });
    const pdf = await reportPdf(figures);
    assert.strictEqual(pdf.subarray(0, 5).toString(), '%PDF-');
    const xlsx = await reportXlsx(figures);
    assert.strictEqual(xlsx.subarray(0, 2).toString(), 'PK');
  }
  console.log('report: all checks passed');
};

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
