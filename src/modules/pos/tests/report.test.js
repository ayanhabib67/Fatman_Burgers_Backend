/**
 * Checks on the sales report's sums and files (no database, no external test runner).
 */
const assert = require('assert');
const { buildFigures } = require('../report/figures');
const { reportPdf } = require('../report/pdf');
const { reportXlsx } = require('../report/xlsx');
const { SECTIONS } = require('../report/sections');
const { sectionPdf, sectionXlsx } = require('../report/sectionFile');
const { register } = require('../report/stockRegister');
const { ALL, cleanPerms, ROLES } = require('../../access/catalogue');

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
  /* ---- each section on its own ---- */
  const person = { _id: 'p1', displayName: 'Atif', department: { name: 'Kitchen' } };
  const shelf = [{ id: 201, name: 'buns', unit: 'pcs' }, { id: 202, name: 'mince', unit: 'g' }, { id: 203, name: 'never counted', unit: 'pcs' }];
  const book = {
    items: shelf, from: '2026-12-02', to: '2026-12-03', start: '2026-12-01',
    recipes: [{ id: 'Burgers|OG', lines: [{ s: 201, q: 1 }, { s: 202, q: 90 }] }, { id: 'Add-ons|Patty', lines: [{ s: 202, q: 50 }] }, { id: 'Burgers|Old', deleted: true, lines: [{ s: 201, q: 9 }] }],
    moves: [
      { id: 10, iso: '2026-12-01', s: 201, kind: 'count', q: 100 },
      { id: 30, iso: '2026-12-02', s: 201, kind: 'waste', q: -5 },
      { id: 50, iso: '2026-12-03', s: 201, kind: 'count', q: 110 },
      { id: 31, iso: '2026-12-02', s: 202, kind: 'count', q: 1000 },
    ],
    ins: [{ id: 25, iso: '2026-12-02', s: 201, q: 30, amount: 900 }],
    orders: [
      { id: 20, iso: '2026-12-01', items: [{ c: 'Burgers', n: 'OG', q: 2 }] },
      { id: 40, iso: '2026-12-02', items: [{ c: 'Deals', n: 'Box', q: 2, parts: [{ c: 'Burgers', n: 'OG', q: 2 }], mods: [{ n: 'Patty' }] }, { c: 'Burgers', n: 'OG', q: 1, cancel: true }, { c: 'Burgers', n: 'Old', q: 1 }] },
    ],
  };
  const stockRows = register(book);
  const [buns, mince, never] = stockRows;
  /* 98 to open with, 30 in, 5 wasted, 4 sold: 119 by the books and 110 counted */
  assert.deepStrictEqual([buns.open, buns.inn, buns.waste, buns.sale, buns.gap, buns.close], [98, 30, 5, 4, -9, 110]);
  assert.deepStrictEqual([mince.open, mince.sale, mince.close], [1000, 460, 540]);
  assert.deepStrictEqual([never.open, never.close], [null, null]);

  const data = {
    figures: f,
    voids: { rows: [{ ...orders[0], reason: 'Wrong items', voidedBy: 'Atif' }] },
    unpaid: { rows: [orders[5]] },
    credit: { rows: [{ ...orders[4], credit: { id: 1, name: 'Wahab', paid: { by: 'Salary', iso: '2026-12-04' } } }, { ...orders[4], credit: { id: 1, name: 'Wahab' } }] },
    drawer: {
      closes: [{ day: '2026-12-01', expected: 1000, counted: 900, by: 'Atif' }, { day: '2026-12-02', opening: 5 }],
      moves: [{ id: 1, day: '2026-12-01', amount: -500, adv: 'Wahab' }, { id: 2, day: '2026-12-01', amount: -700, sir: true }, { id: 3, day: '2026-12-01', amount: 300, reason: 'Change' }],
    },
    vendors: { vendors: [{ id: 'v1', name: 'Gas' }], payments: [{ vendor: 'v1', day: '2026-12-01', from: '2026-11-01', to: '2026-11-30', material: 'Cylinders', qty: 3, unit: 'pcs', method: 'Cheque', paidBy: 'Ali', amount: 9000 }] },
    stock: { ...book, rows: stockRows },
    gas: { days: [{ date: '2026-12-01', usedKg: 12.5, burnMin: 90, seenMin: 600, firstOn: 1, lastOff: 2, events: [{ t: 1, kind: 'added', kg: 45 }] }, { date: '2026-12-02', usedKg: 0, burnMin: 0, seenMin: 0, events: [] }] },
    reviews: { rows: [{ day: '2026-12-01', stars: 2, tags: ['Taste'], text: 'long '.repeat(150), name: '' }] },
    attendance: { rows: [{ employee: person, workDate: '2026-12-01', status: 'Late', timeIn: '16:10', lateMinutes: 10, workingMinutes: 480 }, { employee: person, workDate: '2026-12-02', status: 'Absent' }] },
    leave: { rows: [{ employee: person, leaveType: 'Sick', fromDate: '2026-12-01', toDate: '2026-12-02', days: 2, status: 'approved', reason: 'private' }] },
    overtime: { rows: [{ employee: person, workDate: '2026-12-01', task: 'Cleaning', startedAt: new Date(1), endedAt: null, completeHours: 2 }] },
  };
  const made = {};
  for (const [key, s] of Object.entries(SECTIONS)) {
    assert.ok(!s.needs || ALL.includes(s.needs), `${key} asks for a permission that exists`);
    made[key] = s.make(data[s.from]);
    for (const table of made[key].tables) for (const row of table.rows) assert.strictEqual(row.length, table.cols.length, `${key}, ${table.name}`);
    const doc = { ...made[key], name: s.name, from: f.from, to: f.to, openDay: '', madeAt: 0 };
    assert.strictEqual((await sectionPdf(doc)).subarray(0, 5).toString(), '%PDF-');
    assert.strictEqual((await sectionXlsx(doc)).subarray(0, 2).toString(), 'PK');
  }
  const card = (key, name) => made[key].cards.find((c) => c[0] === name)[1];
  assert.strictEqual(card('sales', 'Total with tax'), t.total);
  assert.strictEqual(card('credit', 'Still to settle'), 500);
  assert.strictEqual(card('credit', 'Cut from salary'), 500);
  assert.strictEqual(card('advance', 'Together'), 1200);
  assert.strictEqual(card('days', 'Short, in all'), 100);
  assert.strictEqual(made.days.tables[2].rows.length, 1, 'advances stay out of the cash list');
  assert.strictEqual(card('gas', 'Days read'), 1);
  assert.ok(!JSON.stringify(made.leave).includes('private'));
  const byDay = made.tax.tables[1].rows;
  assert.strictEqual(byDay.reduce((n, r) => n + r[r.length - 1], 0), t.tax);

  console.log('report: all checks passed');
};

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
