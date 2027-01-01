const { count, orderNo, ratesText } = require('./words');

/*
 * One report for each thing (1 Jan 2027). Every section turns its records into the same plain shape, and sectionFile.js
 * makes the PDF or the Excel file of it:
 *   { cards: [[name, value, unit]], tables: [{ name, title, note, cols: [[title, width, kind]], rows }] }
 * Kinds: t text, d day, s day without its weekday, n whole amount, q quantity, p share (0 to 1); a '+' after it adds the column up.
 * `needs` is the page the same figures are on: whoever cannot open that page cannot download it either.
 * The ones without it hold only what the full sales report already shows.
 */
const num = (v) => Number(v) || 0;
const r2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
const text = (v, max = 80) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const sum = (list, f) => r2(list.reduce((n, x) => n + num(f(x)), 0));
const keyOf = (v) => text(v).toLowerCase();
const share = (part, whole) => (whole ? part / whole : 0);
/* rows put together by a key, in the order they came */
const groupBy = (list, key) => {
  const map = new Map();
  for (const x of list) {
    const k = key(x);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(x);
  }
  return [...map.values()];
};
const itemsText = (o) =>
  (o.items || [])
    .filter(Boolean)
    .map((i) => `${i.cancel ? 'Cancel ' : ''}${text(i.n)}${num(i.q) > 1 ? ` x${i.q}` : ''}`)
    .join(', ');
const CLOCK = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Karachi', hour: 'numeric', minute: '2-digit', hour12: true });
const clock = (ms) => (ms ? CLOCK.format(new Date(ms)).replace(/\b[ap]m\b/i, (x) => x.toUpperCase()) : '-');
const byDay = (a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : num(a.id) - num(b.id));

/* ---------- from the sales figures ---------- */
const RS = 'Rs';
const sales = (f) => ({
  cards: [['Orders', f.totals.orders], ['Discounts', f.totals.discount, RS], ['Sales before tax', f.totals.net, RS], ['Tax', f.totals.tax, RS], ['Total with tax', f.totals.total, RS]],
  tables: [
    {
      name: 'Daily sales', title: 'Day by day',
      note: f.totals.fees ? `Sales before tax include Rs ${Math.round(f.totals.fees).toLocaleString('en-US')} of delivery charges.` : '',
      cols: [['Date', 15, 'd'], ['Orders', 9, 'n+'], ['Menu price', 13, 'n+'], ['Discounts', 12, 'n+'], ['Sales before tax', 16, 'n+'], ['Tax', 11, 'n+'], ['Total with tax', 15, 'n+']],
      rows: f.daily.map((d) => [d.day, d.orders, d.menu, d.discount, d.net, d.tax, d.total]),
    },
    {
      name: 'Dine in and takeaway', title: 'Dine in, takeaway and delivery', note: 'With tax.',
      cols: [['Kind', 30, 't'], ['Orders', 12, 'n+'], ['Sales with tax', 16, 'n+'], ['Share', 10, 'p']],
      rows: f.services.map((s) => [s.name, s.orders, s.total, share(s.total, f.totals.total)]),
    },
  ],
});
const TAX_NOTE = 'The till works out tax on the menu price, before the discount.';
const tax = (f) => ({
  cards: [['Sales before tax', f.totals.net, RS], ['Tax', f.totals.tax, RS], ['Total with tax', f.totals.total, RS]],
  tables: [
    {
      name: 'Tax by payment', title: 'Tax by payment method', note: TAX_NOTE,
      cols: [['Payment', 18, 't'], ['Orders', 9, 'n+'], ['Menu price', 14, 'n+'], ['Sales before tax', 16, 'n+'], ['Tax rate', 11, 't'], ['Tax', 12, 'n+'], ['Total with tax', 15, 'n+']],
      rows: f.payments.map((p) => [p.name, p.orders, p.menu, p.net, ratesText(p.rates), p.tax, p.total]),
    },
    {
      name: 'Tax by day', title: 'Tax day by day',
      cols: [['Date', 15, 'd'], ...f.payments.map((p) => [p.name, 13, 'n+']), ['Total tax', 13, 'n+']],
      rows: f.daily.map((d) => [d.day, ...f.payments.map((p) => d.taxBy[p.key]), d.tax]),
    },
  ],
});
const payments = (f) => ({
  cards: f.payments.map((p) => [p.name, p.total, RS]),
  tables: [
    {
      name: 'By method', title: 'Sales by payment method', note: TAX_NOTE,
      cols: [['Payment', 16, 't'], ['Orders', 9, 'n+'], ['Discounts', 13, 'n+'], ['Sales before tax', 16, 'n+'], ['Tax', 12, 'n+'], ['Total with tax', 16, 'n+'], ['Share', 9, 'p']],
      rows: f.payments.map((p) => [p.name, p.orders, p.discount, p.net, p.tax, p.total, share(p.total, f.totals.total)]),
    },
    {
      name: 'By day', title: 'How customers paid, day by day', note: 'With tax.',
      cols: [['Date', 15, 'd'], ...f.payments.map((p) => [p.name, 14, 'n+']), ['Total', 14, 'n+']],
      rows: f.daily.map((d) => [d.day, ...f.payments.map((p) => d.pay[p.key]), d.total]),
    },
  ],
});
const items = (f) => ({
  cards: [['Items sold', f.items.units], ['Inside deals', f.items.inDeals], ['Menu price', f.totals.menu, RS], ['After discounts', r2(f.totals.menu - f.totals.discount), RS]],
  tables: [
    {
      name: 'Items', title: 'Every item', note: 'Amounts are at menu price with add-ons, before tax. A deal counts once as a deal; what it holds is under "Inside deals".',
      cols: [['Item', 32, 't'], ['Category', 15, 't'], ['Sold', 8, 'n+'], ['Inside deals', 12, 'n+'], ['Menu price', 13, 'n+'], ['Discount', 11, 'n+'], ['After discount', 14, 'n+']],
      rows: f.items.groups.flatMap((g) => g.items.map((i) => [i.name, i.category, i.alone, i.inDeals, i.amount, i.discount, r2(i.amount - i.discount)])),
    },
    {
      name: 'Add-ons', title: 'Add-ons put on items', note: "Their price is already in the item's amount above.",
      cols: [['Add-on', 40, 't'], ['Quantity', 14, 'n+'], ['Amount', 16, 'n+']],
      rows: f.items.addons.map((a) => [a.name, a.units, a.amount]),
    },
  ],
});
const categories = (f) => ({
  cards: [['Categories', f.categories.length], ['Items sold', f.items.units], ['Sales with tax', f.totals.total, RS]],
  tables: [
    {
      name: 'Categories', title: 'Sales by category', note: "With tax. Each order's discount and tax are shared over its items.",
      cols: [['Category', 30, 't'], ['Quantity', 14, 'n+'], ['Sales with tax', 20, 'n+'], ['Share', 12, 'p']],
      rows: f.categories.map((c) => [c.name, c.units, c.total, share(c.total, f.totals.total)]),
    },
  ],
});
const discounts = (f) => {
  const d = f.discounts;
  return {
    cards: [['Discounts given', d.total, RS], ['Orders with a discount', d.list.length], ['Share of menu price', share(d.total, f.totals.menu), '%']],
    tables: [
      {
        name: 'Kinds', title: 'Kinds of discount',
        cols: [['Kind of discount', 32, 't'], ['Rate', 10, 'p'], ['Orders', 10, 'n+'], ['Menu price', 16, 'n+'], ['Discount', 16, 'n+']],
        rows: d.byKind.map((x) => [x.kind, x.pct / 100, x.orders, x.menu, x.discount]),
      },
      {
        name: 'Who got it', title: 'Who got how much', note: 'By the name typed on the order; "Walk-in" is an order with no name.',
        cols: [['Customer', 36, 't'], ['Orders', 10, 'n+'], ['Menu price', 16, 'n+'], ['Discount', 16, 'n+'], ['Average', 11, 'p']],
        rows: d.byCustomer.map((x) => [x.customer, x.orders, x.menu, x.discount, share(x.discount, x.menu)]),
      },
      {
        name: 'Orders', title: 'Every order with a discount', note: '"Order made by" is who rang the order. The till does not record who approved the discount.',
        cols: [['Date', 14, 'd'], ['Order', 9, 't'], ['Customer', 24, 't'], ['Kind', 21, 't'], ['Rate', 8, 'p'], ['Menu price', 12, 'n+'], ['Discount', 11, 'n+'], ['Order made by', 15, 't']],
        rows: d.list.map((x) => [x.day, orderNo(x.no), x.customer, x.kind, x.pct / 100, x.menu, x.discount, x.by]),
      },
    ],
  };
};
const expenses = (f) => {
  const list = f.expenses;
  const till = list.filter((e) => e.till);
  return {
    cards: [['Total expenses', f.totals.expenses, RS], ['Paid from the till', sum(till, (e) => e.amount), RS], ['Paid another way', sum(list.filter((e) => !e.till), (e) => e.amount), RS], ['Entries', list.length]],
    tables: [
      {
        name: 'By item', title: 'What the money went on', note: 'Entries typed with the same name are put together.',
        cols: [['Item', 46, 't'], ['Times', 10, 'n+'], ['Amount', 16, 'n+'], ['Share', 10, 'p']],
        rows: groupBy(list, (e) => keyOf(e.name))
          .map((g) => [g[0].name, g.length, sum(g, (e) => e.amount), share(sum(g, (e) => e.amount), f.totals.expenses)])
          .sort((a, b) => b[2] - a[2]),
      },
      {
        name: 'By day', title: 'Day by day',
        cols: [['Date', 20, 'd'], ['Entries', 12, 'n+'], ['Amount', 16, 'n+']],
        rows: f.daily.filter((d) => d.expenseLines.length).map((d) => [d.day, d.expenseLines.length, d.expenses]),
      },
      {
        name: 'Every expense', title: 'Every expense', note: 'Names are as typed in the till.',
        cols: [['Date', 15, 'd'], ['Item', 40, 't'], ['Paid from the till', 16, 't'], ['Logged by', 16, 't'], ['Amount', 13, 'n+']],
        rows: list.map((e) => [e.day, e.name, e.till ? 'Yes' : 'No', e.by, e.amount]),
      },
    ],
  };
};

/* ---------- orders by their state ---------- */
const voids = ({ rows }) => {
  const list = [...rows].sort(byDay);
  return {
    cards: [['Voided orders', list.length], ['Amount taken out of sales', sum(list, (o) => o.total), RS]],
    tables: [
      {
        name: 'Reasons', title: 'Why they were voided',
        cols: [['Reason', 46, 't'], ['Orders', 12, 'n+'], ['Amount', 16, 'n+']],
        rows: groupBy(list, (o) => keyOf(o.reason)).map((g) => [text(g[0].reason) || 'No reason given', g.length, sum(g, (o) => o.total)]).sort((a, b) => b[2] - a[2]),
      },
      {
        name: 'Voided orders', title: 'Every voided order', note: 'The date is the day it was voided.',
        cols: [['Date', 14, 'd'], ['Order', 9, 't'], ['Customer', 18, 't'], ['Items', 32, 't'], ['Reason', 18, 't'], ['Voided by', 13, 't'], ['Amount', 11, 'n+']],
        rows: list.map((o) => [o.day, orderNo(num(o.no)), text(o.customer) || 'Walk-in', itemsText(o), text(o.reason), text(o.voidedBy), num(o.total)]),
      },
    ],
  };
};
const accounts = ({ rows }) => {
  const list = [...rows].sort(byDay);
  const people = groupBy(list, (o) => keyOf(o.customer));
  return {
    notes: ['Orders rung in these days that are still not paid now.'],
    cards: [['Still to be paid', sum(list, (o) => o.total), RS], ['Names', people.length], ['Unpaid orders', list.length]],
    tables: [
      {
        name: 'Who owes', title: 'Who owes how much',
        cols: [['Name', 40, 't'], ['Orders', 12, 'n+'], ['Oldest order', 16, 'd'], ['Amount', 16, 'n+']],
        rows: people.map((g) => [text(g[0].customer) || 'Walk-in', g.length, g[0].day, sum(g, (o) => o.total)]).sort((a, b) => b[3] - a[3]),
      },
      {
        name: 'Unpaid orders', title: 'Every unpaid order',
        cols: [['Date', 14, 'd'], ['Order', 9, 't'], ['Name', 22, 't'], ['Items', 40, 't'], ['Amount', 12, 'n+']],
        rows: list.map((o) => [o.day, orderNo(num(o.no)), text(o.customer) || 'Walk-in', itemsText(o), num(o.total)]),
      },
    ],
  };
};
const credit = ({ rows }) => {
  const list = rows.filter((o) => o.credit && !o.adj).sort(byDay);
  const state = (o) => (!o.credit.paid ? 'open' : o.credit.paid.by === 'Cash' ? 'cash' : 'salary');
  const of = (l, s) => sum(l.filter((o) => state(o) === s), (o) => o.total);
  const WORDS = { open: 'To settle', cash: 'Paid cash', salary: 'Cut from salary' };
  return {
    notes: ['What was eaten on credit in these days, and how much of it is settled by now.'],
    cards: [['Eaten on credit', sum(list, (o) => o.total), RS], ['Paid in cash', of(list, 'cash'), RS], ['Cut from salary', of(list, 'salary'), RS], ['Still to settle', of(list, 'open'), RS]],
    tables: [
      {
        name: 'By person', title: 'By person',
        cols: [['Name', 30, 't'], ['Orders', 10, 'n+'], ['Eaten', 14, 'n+'], ['Paid cash', 14, 'n+'], ['Cut from salary', 15, 'n+'], ['Still to settle', 15, 'n+']],
        rows: groupBy(list, (o) => (o.credit.id ? `p${o.credit.id}` : keyOf(o.credit.name)))
          .map((g) => [text(g[0].credit.name), g.length, sum(g, (o) => o.total), of(g, 'cash'), of(g, 'salary'), of(g, 'open')])
          .sort((a, b) => b[2] - a[2]),
      },
      {
        name: 'Credit orders', title: 'Every order on credit',
        cols: [['Date', 14, 'd'], ['Order', 9, 't'], ['Name', 18, 't'], ['Items', 34, 't'], ['State', 15, 't'], ['Settled on', 14, 'd'], ['Amount', 11, 'n+']],
        rows: list.map((o) => [o.day, orderNo(num(o.no)), text(o.credit.name), itemsText(o), WORDS[state(o)], o.credit.paid?.iso || '', num(o.total)]),
      },
    ],
  };
};

/* ---------- money from the drawer ---------- */
const advance = ({ moves }) => {
  const out = moves.filter((m) => num(m.amount) < 0).sort(byDay);
  const staff = out.filter((m) => m.adv);
  const sheraz = out.filter((m) => m.sir && !m.adv);
  const taken = (l) => sum(l, (m) => -num(m.amount));
  return {
    cards: [['Advances to staff', taken(staff), RS], ['Given to Sheraz', taken(sheraz), RS], ['Together', taken([...staff, ...sheraz]), RS]],
    tables: [
      {
        name: 'By person', title: 'Advances by person',
        cols: [['Name', 40, 't'], ['Advances', 12, 'n+'], ['Last one', 16, 'd'], ['Amount', 16, 'n+']],
        rows: groupBy(staff, (m) => keyOf(m.adv)).map((g) => [text(g[0].adv), g.length, g[g.length - 1].day, taken(g)]).sort((a, b) => b[3] - a[3]),
      },
      {
        name: 'Every advance', title: 'Every advance',
        cols: [['Date', 15, 'd'], ['Name', 26, 't'], ['Note', 30, 't'], ['Given by', 16, 't'], ['Amount', 13, 'n+']],
        rows: staff.map((m) => [m.day, text(m.adv), text(m.note), text(m.by), -num(m.amount)]),
      },
      {
        name: 'Sheraz', title: 'Money given to Sheraz',
        cols: [['Date', 15, 'd'], ['What for', 46, 't'], ['Given by', 18, 't'], ['Amount', 13, 'n+']],
        rows: sheraz.map((m) => [m.day, text(m.note), text(m.by), -num(m.amount)]),
      },
    ],
  };
};
const days = ({ closes, moves }) => {
  const list = closes.filter((d) => d.counted != null).sort(byDay);
  const gap = (d) => num(d.counted) - num(d.expected);
  const cash = moves.filter((m) => num(m.amount) && !m.adv && !m.sir).sort(byDay);
  const short = list.filter((d) => gap(d) < 0);
  const over = list.filter((d) => gap(d) > 0);
  const banked = list.filter((d) => d.cardCounted != null || d.transferCounted != null);
  return {
    notes: ['Advances and money for Sheraz are in their own report.'],
    cards: [['Days closed', list.length], ['Short, in all', -sum(short, gap), RS], ['Over, in all', sum(over, gap), RS], ['Cash put in', sum(cash.filter((m) => m.amount > 0), (m) => m.amount), RS], ['Cash taken out', -sum(cash.filter((m) => m.amount < 0), (m) => m.amount), RS]],
    tables: [
      {
        name: 'Day closes', title: 'The drawer at each day close',
        cols: [['Date', 16, 'd'], ['Should have been', 16, 'n'], ['Counted', 14, 'n'], ['Over or short', 14, 'n+'], ['Closed by', 18, 't']],
        rows: list.map((d) => [d.day, num(d.expected), num(d.counted), gap(d), text(d.by)]),
      },
      {
        name: 'Card and transfer', title: 'Card machines and bank', note: 'What was rung on the till against what the machines and the bank showed.',
        cols: [['Date', 16, 'd'], ['Card rung', 13, 'n+'], ['Card machines', 14, 'n+'], ['Difference', 12, 'n+'], ['Transfer rung', 14, 'n+'], ['Bank', 13, 'n+'], ['Difference', 12, 'n+']],
        rows: banked.map((d) => [d.day, num(d.cardExpected), num(d.cardCounted), num(d.cardCounted) - num(d.cardExpected), num(d.transferExpected), num(d.transferCounted), num(d.transferCounted) - num(d.transferExpected)]),
      },
      {
        name: 'Cash in and out', title: 'Cash put in and taken out',
        cols: [['Date', 15, 'd'], ['Reason', 42, 't'], ['By', 16, 't'], ['Put in', 12, 'n+'], ['Taken out', 12, 'n+']],
        rows: cash.map((m) => [m.day, text(m.reason), text(m.by), m.amount > 0 ? num(m.amount) : 0, m.amount < 0 ? -num(m.amount) : 0]),
      },
    ],
  };
};
const METHOD = { Cash: 'Cash', Cheque: 'Cheque', Transfer: 'Transfer' };
const vendors = ({ vendors: names, payments: rows }) => {
  const nameOf = new Map(names.map((v) => [v.id, v.name]));
  const name = (p) => nameOf.get(p.vendor) || 'Removed vendor';
  return {
    notes: ['By the day the payment was made. These payments are kept apart from expenses.'],
    cards: [['Paid to vendors', sum(rows, (p) => p.amount), RS], ['Payments', rows.length], ...Object.keys(METHOD).map((m) => [METHOD[m], sum(rows.filter((p) => p.method === m), (p) => p.amount), RS])],
    tables: [
      {
        name: 'By vendor', title: 'By vendor',
        cols: [['Vendor', 40, 't'], ['Payments', 12, 'n+'], ['Last payment', 16, 'd'], ['Amount', 16, 'n+']],
        rows: groupBy(rows, (p) => p.vendor).map((g) => [name(g[0]), g.length, g[g.length - 1].day, sum(g, (p) => p.amount)]).sort((a, b) => b[3] - a[3]),
      },
      {
        name: 'Every payment', title: 'Every payment',
        cols: [['Paid on', 11, 's'], ['Vendor', 21, 't'], ['From', 10, 's'], ['To', 10, 's'], ['Material', 24, 't'], ['Quantity', 16, 't'], ['Method', 12, 't'], ['Paid by', 14, 't'], ['Amount', 12, 'n+']],
        rows: rows.map((p) => [p.day, name(p), p.from, p.to, p.material, `${p.qty} ${p.unit || ''}`.trim(), METHOD[p.method] || p.method, p.paidBy, p.amount]),
      },
    ],
  };
};

/* ---------- the shelf and the kitchen ---------- */
const big = { g: 'kg', ml: 'litres' };
const qty = (v, unit) => (v == null ? null : Math.round((big[unit] ? v / 1000 : v) * 1000) / 1000);
const unitOf = (it) => big[it?.unit] || it?.unit || '';
const stock = ({ items: list, rows, moves, ins, from, to }) => {
  const item = new Map(list.map((i) => [num(i.id), i]));
  const known = (s) => text(item.get(num(s))?.name) || 'Removed item';
  const inDays = (x) => x.iso >= from && x.iso <= to;
  const when = (a, b) => (a.iso < b.iso ? -1 : a.iso > b.iso ? 1 : num(a.id) - num(b.id));
  const arrived = [
    ...ins.filter((e) => inDays(e) && num(e.q) > 0).map((e) => ({ ...e, paid: num(e.amount) })),
    ...moves.filter((m) => m.kind === 'in' && inDays(m)).map((m) => ({ ...m, paid: 0, sup: 'Made here' })),
  ].sort(when);
  const out = moves.filter((m) => (m.kind === 'use' || m.kind === 'waste') && inDays(m)).sort(when);
  const counts = moves.filter((m) => m.kind === 'count' && inDays(m)).sort(when);
  const q = (x, v) => qty(v, item.get(num(x.s))?.unit);
  const U = (x) => unitOf(item.get(num(x.s)));
  const shown = rows.filter((x) => x.open != null || x.close != null || x.inn || x.sale || x.use || x.waste).sort((a, b) => text(a.item.name).localeCompare(text(b.item.name)));
  return {
    notes: ['"Not known" means the item was never counted, or not for a long time.'],
    cards: [['Paid for stock', sum(arrived, (e) => e.paid), RS], ['Items that came in', new Set(arrived.map((e) => num(e.s))).size], ['Waste entries', out.filter((m) => m.kind === 'waste').length], ['Counts', counts.length]],
    tables: [
      {
        name: 'Register', title: 'Every stock item', note: 'Opening stock, plus what came in, less what the recipes say was sold and what was used or wasted. A count corrects the balance.',
        cols: [['Item', 24, 't'], ['Unit', 8, 't'], ['Opening', 11, 'q'], ['Came in', 11, 'q'], ['Sold', 11, 'q'], ['Used', 9, 'q'], ['Wasted', 10, 'q'], ['Count gap', 11, 'q'], ['Closing', 11, 'q']],
        rows: shown.map((x) => {
          const u = x.item.unit;
          const or = (v) => (v == null ? 'Not known' : qty(v, u));
          return [text(x.item.name), unitOf(x.item), or(x.open), qty(x.inn, u), qty(x.sale, u), qty(x.use, u), qty(x.waste, u), qty(x.gap, u), or(x.close)];
        }),
      },
      {
        name: 'Came in', title: 'What came in',
        cols: [['Date', 15, 'd'], ['Item', 24, 't'], ['Quantity', 11, 'q'], ['Unit', 8, 't'], ['From', 20, 't'], ['Entered by', 15, 't'], ['Paid', 12, 'n+']],
        rows: arrived.map((e) => [e.iso, known(e.s), q(e, e.q), U(e), text(e.sup), text(e.by), e.paid]),
      },
      {
        name: 'Used and wasted', title: 'Used in the shop and wasted',
        cols: [['Date', 15, 'd'], ['Item', 24, 't'], ['Kind', 10, 't'], ['Quantity', 11, 'q'], ['Unit', 8, 't'], ['Note', 24, 't'], ['By', 14, 't']],
        rows: out.map((m) => [m.iso, known(m.s), m.kind === 'use' ? 'Used' : 'Wasted', q(m, Math.abs(num(m.q))), U(m), text(m.note), text(m.by)]),
      },
      {
        name: 'Counts', title: 'Stock counts', note: '"Should have been" is empty on the first count of an item.',
        cols: [['Date', 15, 'd'], ['Item', 26, 't'], ['Should have been', 16, 'q'], ['Counted', 12, 'q'], ['Gap', 11, 'q'], ['Unit', 8, 't'], ['By', 15, 't']],
        rows: counts.map((m) => [m.iso, known(m.s), m.exp == null ? '' : q(m, num(m.exp)), q(m, num(m.q)), m.exp == null ? '' : q(m, num(m.q) - num(m.exp)), U(m), text(m.by)]),
      },
    ],
  };
};
const gas = ({ days: list }) => {
  const seen = list.filter((d) => d.seenMin);
  const used = sum(seen, (d) => d.usedKg);
  const hours = (m) => Math.round((m / 60) * 10) / 10;
  const events = seen.flatMap((d) => d.events.map((e) => ({ ...e, day: d.date })));
  return {
    notes: ['From the scale under the cylinders. Days it was not read are left out.'],
    cards: [['Gas used', used, 'kg'], ['Average a day', seen.length ? Math.round((used / seen.length) * 10) / 10 : 0, 'kg'], ['Hours burning', hours(seen.reduce((n, d) => n + d.burnMin, 0))], ['Days read', seen.length]],
    tables: [
      {
        name: 'Gas by day', title: 'Day by day',
        cols: [['Date', 16, 'd'], ['Gas used, kg', 14, 'q+'], ['Hours burning', 14, 'q+'], ['First on', 13, 't'], ['Last off', 13, 't'], ['Hours read', 13, 'q']],
        rows: seen.map((d) => [d.date, d.usedKg, hours(d.burnMin), clock(d.firstOn), d.burningNow ? 'Still on' : clock(d.lastOff), hours(d.seenMin)]),
      },
      {
        name: 'Cylinders', title: 'Cylinders put on and taken off',
        cols: [['Date', 16, 'd'], ['Time', 14, 't'], ['What', 24, 't'], ['Weight, kg', 14, 'q']],
        rows: events.map((e) => [e.day, clock(e.t), e.kind === 'added' ? 'Put on or refilled' : 'Taken off', e.kg]),
      },
    ],
  };
};
const reviews = ({ rows }) => {
  const avg = rows.length ? Math.round((rows.reduce((n, r) => n + r.stars, 0) / rows.length) * 10) / 10 : 0;
  return {
    cards: [['Reviews', rows.length], ['Average stars', avg], ['3 stars or fewer', rows.filter((r) => r.stars <= 3).length]],
    tables: [
      {
        name: 'Stars', title: 'How many of each',
        cols: [['Stars', 20, 't'], ['Reviews', 14, 'n+'], ['Share', 12, 'p']],
        rows: [5, 4, 3, 2, 1].map((s) => [count(s, 'star'), rows.filter((r) => r.stars === s).length, share(rows.filter((r) => r.stars === s).length, rows.length)]),
      },
      {
        name: 'Every review', title: 'Every review',
        cols: [['Date', 14, 'd'], ['Stars', 7, 'n'], ['Name', 17, 't'], ['About', 20, 't'], ['What they said', 48, 't']],
        rows: rows.map((r) => [r.day, r.stars, text(r.name) || '-', text((r.tags || []).join(', ')), text(r.text, 1000)]),
      },
    ],
  };
};

/* ---------- HR ---------- */
const who = (e) => [text(e?.displayName) || 'Removed', text(e?.department?.name)];
const byName = (a, b) => who(a[0].employee)[0].localeCompare(who(b[0].employee)[0]);
const AWAY = new Set(['Leave', 'Lieu', 'Official-leave']);
const OFF = new Set(['Weekend', 'Public-holiday']);
const hrs = (min) => Math.round((num(min) / 60) * 10) / 10;
const attendance = ({ rows }) => {
  const n = (l, f) => l.filter(f).length;
  const people = groupBy(rows, (r) => String(r.employee._id)).sort(byName);
  return {
    cards: [['People', people.length], ['Days worked', n(rows, (r) => r.timeIn)], ['Days late', n(rows, (r) => num(r.lateMinutes) > 0)], ['Days absent', n(rows, (r) => r.status === 'Absent')], ['Hours worked', Math.round(hrs(rows.reduce((t, r) => t + num(r.workingMinutes), 0)))]],
    tables: [
      {
        name: 'By person', title: 'By person',
        cols: [['Name', 22, 't'], ['Department', 15, 't'], ['Worked', 9, 'n+'], ['Late', 7, 'n+'], ['Late min', 10, 'n+'], ['Half-day', 10, 'n+'], ['Absent', 9, 'n+'], ['Leave', 8, 'n+'], ['Off', 7, 'n+'], ['Hours', 9, 'q+']],
        rows: people.map((g) => [
          ...who(g[0].employee), n(g, (r) => r.timeIn), n(g, (r) => num(r.lateMinutes) > 0), g.reduce((t, r) => t + num(r.lateMinutes), 0),
          n(g, (r) => r.status === 'Half-day'), n(g, (r) => r.status === 'Absent'), n(g, (r) => AWAY.has(r.status)), n(g, (r) => OFF.has(r.status)),
          hrs(g.reduce((t, r) => t + num(r.workingMinutes), 0)),
        ]),
      },
      {
        name: 'Every day', title: 'Every day',
        cols: [['Date', 14, 'd'], ['Name', 24, 't'], ['Status', 17, 't'], ['In', 9, 't'], ['Out', 9, 't'], ['Late min', 10, 'n'], ['Hours', 9, 'q']],
        rows: people.flatMap((g) => g.map((r) => [r.workDate, who(r.employee)[0], r.status === 'Open' ? 'Not closed yet' : r.status, r.timeIn || '', r.timeOut || '', num(r.lateMinutes), hrs(r.workingMinutes)])),
      },
    ],
  };
};
const LEAVE = { pending_hod: 'Waiting', pending_hr: 'Waiting', approved: 'Approved', rejected: 'Rejected' };
const leave = ({ rows }) => {
  const ok = rows.filter((r) => r.status === 'approved');
  return {
    notes: ['Every leave that touches these days. Reasons are left out; they are on the HR leave page.'],
    cards: [['Requests', rows.length], ['Approved', ok.length], ['Waiting', rows.filter((r) => LEAVE[r.status] === 'Waiting').length], ['Rejected', rows.filter((r) => r.status === 'rejected').length]],
    tables: [
      {
        name: 'Leave', title: 'Every leave', note: '"Days" is the whole leave, also when part of it is outside this period.',
        cols: [['Name', 24, 't'], ['Department', 16, 't'], ['Kind', 22, 't'], ['From', 14, 'd'], ['To', 14, 'd'], ['Days', 8, 'q'], ['State', 11, 't']],
        rows: rows.map((r) => [...who(r.employee), `${r.leaveType}${r.halfDay ? ', half day' : ''}`, r.fromDate, r.toDate, r.days, LEAVE[r.status] || r.status]),
      },
    ],
  };
};
const overtime = ({ rows }) => ({
  notes: ['Only full hours count as overtime.'],
  cards: [['Overtime hours', rows.reduce((n, r) => n + num(r.completeHours), 0)], ['Times', rows.length], ['People', new Set(rows.map((r) => String(r.employee._id))).size]],
  tables: [
    {
      name: 'By person', title: 'By person',
      cols: [['Name', 34, 't'], ['Department', 22, 't'], ['Times', 12, 'n+'], ['Full hours', 14, 'n+']],
      rows: groupBy(rows, (r) => String(r.employee._id)).sort(byName).map((g) => [...who(g[0].employee), g.length, g.reduce((n, r) => n + num(r.completeHours), 0)]),
    },
    {
      name: 'Every overtime', title: 'Every overtime',
      cols: [['Date', 14, 'd'], ['Name', 22, 't'], ['Work', 30, 't'], ['Started', 12, 't'], ['Ended', 12, 't'], ['Full hours', 11, 'n+']],
      rows: rows.map((r) => [r.workDate, who(r.employee)[0], text(r.task, 300), clock(+r.startedAt), r.endedAt ? clock(+r.endedAt) : 'Running', num(r.completeHours)]),
    },
  ],
});

/* In the order the Reports page lists them. `from` names what the service has to read. */
const SECTIONS = {
  sales: { name: 'Daily sales', file: 'Sales', from: 'figures', make: sales },
  tax: { name: 'Tax', file: 'Tax', from: 'figures', make: tax },
  payments: { name: 'Payment methods', file: 'Payment_Methods', from: 'figures', make: payments },
  items: { name: 'Items sold', file: 'Items_Sold', from: 'figures', make: items },
  categories: { name: 'Sales by category', file: 'Categories', from: 'figures', make: categories },
  discounts: { name: 'Discounts', file: 'Discounts', from: 'figures', make: discounts },
  expenses: { name: 'Expenses', file: 'Expenses', from: 'figures', make: expenses },
  voids: { name: 'Voided orders', file: 'Voided_Orders', needs: 'pos.today', from: 'voids', make: voids },
  accounts: { name: 'Unpaid orders', file: 'Unpaid_Orders', needs: 'pos.accounts', from: 'unpaid', make: accounts },
  credit: { name: 'Staff credit', file: 'Staff_Credit', needs: 'pos.credit', from: 'credit', make: credit },
  advance: { name: 'Advances and Sheraz', file: 'Advances', needs: 'pos.advance', from: 'drawer', make: advance },
  vendors: { name: 'Vendor payments', file: 'Vendor_Payments', needs: 'pos.vendors', from: 'vendors', make: vendors },
  days: { name: 'Day closes and cash', file: 'Day_Closes', needs: 'pos.days', from: 'drawer', make: days },
  stock: { name: 'Inventory', file: 'Inventory', needs: 'pos.stock', from: 'stock', make: stock },
  gas: { name: 'Gas', file: 'Gas', needs: 'pos.gas', from: 'gas', make: gas },
  reviews: { name: 'Customer reviews', file: 'Reviews', needs: 'pos.reviews', from: 'reviews', make: reviews },
  attendance: { name: 'Attendance', file: 'Attendance', needs: 'hr.attendance', from: 'attendance', make: attendance },
  leave: { name: 'Leave', file: 'Leave', needs: 'hr.leave', from: 'leave', make: leave },
  overtime: { name: 'Overtime', file: 'Overtime', needs: 'hr.overtime', from: 'overtime', make: overtime },
};

module.exports = { SECTIONS };
