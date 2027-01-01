/*
 * The sums behind the sales report (31 Dec 2026). No database here: rows in, figures out.
 *
 * They follow the till's own rules, so the report agrees with the dashboard and the day close:
 * - a business day runs 04:00 to 04:00 Pakistan time, and a record carries the day it belongs to;
 * - voided orders and deleted expenses are out;
 * - an order's total already has its discount taken off and its tax added; tax is on the price before discount;
 * - remakes and changes to paid orders count in the money but not in the number of orders;
 * - expenses stand on their own and are never taken off sales.
 */
const num = (v) => Number(v) || 0;
const r2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
const text = (v, max = 80) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const sum = (list, f) => list.reduce((n, x) => n + num(f(x)), 0);
const bump = (map, key, make) => {
  if (!map.has(key)) map.set(key, make());
  return map.get(key);
};

const PAYMENTS = [
  ['Card', 'Card'],
  ['Cash', 'Cash'],
  ['Transfer', 'Bank transfer'],
  ['Credit', 'Staff credit'],
  ['Unpaid', 'Not paid yet'],
];
const PAY_KEYS = new Set(PAYMENTS.map(([k]) => k));
const payOf = (o) => (PAY_KEYS.has(o.payment) ? o.payment : 'Unpaid');

const daysBetween = (from, to) => {
  const out = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86400000) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
};

const isOrder = (o) => !o.remake && !o.adj;
const linesOf = (o) => (Array.isArray(o.items) ? o.items.filter(Boolean) : []);
const lineSum = (o) => sum(linesOf(o), (i) => num(i.p) * num(i.q));
/* an item taken off a paid order is kept as a line of its own, marked cancel, with a negative price */
const unitsOf = (i) => (i.cancel ? -num(i.q) : num(i.q));
const categoryName = (c) => (c === 'Food' ? 'Other food' : text(c, 40) || 'Other');

const money = (list) => {
  const menu = sum(list, lineSum);
  const total = sum(list, (o) => o.total);
  const tax = sum(list, (o) => o.tax?.tax);
  return { menu: r2(menu), discount: r2(sum(list, (o) => o.discount)), net: r2(total - tax), tax: r2(tax), total: r2(total) };
};

/* How many of each item went out: on its own, and inside deals. */
const itemFigures = (orders) => {
  const items = new Map();
  const addons = new Map();
  const at = (c, n) => bump(items, `${c}|${n}`, () => ({ category: categoryName(c), name: text(n), alone: 0, inDeals: 0, free: 0, amount: 0, discount: 0 }));
  for (const o of orders) {
    if (o.remake) continue; // made again at no charge, not sold
    const whole = lineSum(o);
    for (const i of linesOf(o)) {
      const units = unitsOf(i);
      const row = at(i.c, i.n);
      row.alone += units;
      row.amount += num(i.p) * num(i.q);
      if (whole) row.discount += (num(i.p) * num(i.q) * num(o.discount)) / whole;
      if (i.free) row.free += units;
      for (const p of i.parts || []) at(p.c, p.n).inDeals += units * (num(p.q) || 1);
      for (const m of i.mods || []) {
        const add = bump(addons, text(m.n), () => ({ name: text(m.n), units: 0, amount: 0 }));
        add.units += units;
        add.amount += num(m.p) * num(i.q) * (i.cancel ? -1 : 1);
      }
    }
  }
  const rows = [...items.values()]
    .map((x) => ({ ...x, amount: r2(x.amount), discount: r2(x.discount) }))
    .filter((x) => x.alone || x.inDeals || x.amount);
  const byCategory = new Map();
  for (const x of rows) {
    const c = bump(byCategory, x.category, () => ({ category: x.category, items: [], alone: 0, inDeals: 0, amount: 0, discount: 0 }));
    c.items.push(x);
    for (const k of ['alone', 'inDeals', 'amount', 'discount']) c[k] += x[k];
  }
  const groups = [...byCategory.values()].sort((a, b) => b.amount - a.amount || b.alone - a.alone);
  for (const g of groups) {
    g.amount = r2(g.amount);
    g.discount = r2(g.discount);
    g.items.sort((a, b) => b.alone - a.alone || a.name.localeCompare(b.name));
  }

  /* OG Smash Single + OG Smash Double = OG Smash */
  const kinds = new Map();
  for (const x of rows) {
    const m = /^(.+?)\s+(Single|Double)$/i.exec(x.name);
    if (!m) continue;
    const k = bump(kinds, m[1], () => ({ name: m[1], single: 0, double: 0, inDeals: 0 }));
    k[m[2].toLowerCase()] += x.alone;
    k.inDeals += x.inDeals;
  }
  return {
    groups,
    kinds: [...kinds.values()].sort((a, b) => b.single + b.double - a.single - a.double),
    addons: [...addons.values()].filter((a) => a.units || a.amount).map((a) => ({ ...a, amount: r2(a.amount) })).sort((a, b) => b.units - a.units),
    units: sum(rows, (x) => x.alone),
    inDeals: sum(rows, (x) => x.inDeals),
    free: sum(rows, (x) => x.free),
  };
};

const dealName = (o) => (o.deal?.bank ? `${text(o.deal.bank, 20)} card deal` : '');

/* Who got a discount, how much, and what kind it was. */
const discountFigures = (orders) => {
  const given = orders
    .filter((o) => num(o.discount))
    .map((o) => ({
      day: o.day,
      no: num(o.no),
      customer: text(o.customer, 60) || 'Walk-in',
      kind: dealName(o) || (o.adj ? 'Change to a paid order' : 'Given at the till'),
      card: text(o.deal?.card, 60),
      pct: num(o.discountPct),
      menu: r2(lineSum(o)),
      discount: r2(num(o.discount)),
      by: text(o.by, 30),
      id: num(o.id),
    }))
    .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : a.id - b.id));

  const group = (keyOf, make) => {
    const map = new Map();
    for (const g of given) {
      const row = bump(map, keyOf(g), () => ({ ...make(g), orders: 0, menu: 0, discount: 0 }));
      row.orders += 1;
      row.menu += g.menu;
      row.discount += g.discount;
    }
    return [...map.values()]
      .map((x) => ({ ...x, menu: r2(x.menu), discount: r2(x.discount) }))
      .sort((a, b) => b.discount - a.discount);
  };
  return {
    list: given,
    byKind: group((g) => `${g.kind}|${g.pct}`, (g) => ({ kind: g.kind, pct: g.pct })),
    byCustomer: group((g) => g.customer.toLowerCase(), (g) => ({ customer: g.customer })),
    total: r2(sum(given, (g) => g.discount)),
  };
};

/* One line per thing on the receipt; an old expense without items is its own line. */
const expenseLines = (expenses) =>
  expenses.flatMap((e) => {
    const base = { day: e.day, id: num(e.id), till: e.till !== false, by: text(e.by, 30) };
    const items = (Array.isArray(e.items) ? e.items : []).filter((i) => i && num(i.a));
    if (!items.length) return [{ ...base, name: text(e.name) || 'No name', amount: num(e.amount) }];
    const rows = items.map((i) => ({ ...base, name: text(i.n) || 'No name', amount: num(i.a) }));
    const rest = r2(num(e.amount) - sum(rows, (x) => x.amount));
    if (rest) rows.push({ ...base, name: `${text(e.name)} (rest of the receipt)`, amount: rest });
    return rows;
  });

/**
 * orders and expenses: the records' data with the record's `day` on it, voided and deleted ones already out.
 */
const buildFigures = ({ from, to, orders, expenses, openDay = '' }) => {
  const perDay = new Map(daysBetween(from, to).map((day) => [day, { orders: [], expenses: [] }]));
  for (const o of orders) perDay.get(o.day)?.orders.push(o);
  const lines = expenseLines(expenses).sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : a.id - b.id));
  for (const e of lines) perDay.get(e.day)?.expenses.push(e);

  const daily = [...perDay].map(([day, d]) => ({
    day,
    orders: d.orders.filter(isOrder).length,
    records: d.orders.length,
    ...money(d.orders),
    pay: Object.fromEntries(PAYMENTS.map(([k]) => [k, r2(sum(d.orders.filter((o) => payOf(o) === k), (o) => o.total))])),
    taxBy: Object.fromEntries(PAYMENTS.map(([k]) => [k, r2(sum(d.orders.filter((o) => payOf(o) === k), (o) => o.tax?.tax))])),
    expenses: r2(sum(d.expenses, (e) => e.amount)),
    expenseLines: d.expenses,
  }));

  const payments = PAYMENTS.map(([key, name]) => {
    const list = orders.filter((o) => payOf(o) === key);
    const rates = [...new Set(list.filter((o) => num(o.tax?.tax)).map((o) => num(o.tax.rate)))].sort((a, b) => a - b);
    return { key, name, orders: list.filter(isOrder).length, rates, ...money(list) };
  });

  /* the same split as the dashboard: an order's total shared over its items by price */
  const categories = new Map();
  for (const o of orders) {
    const whole = lineSum(o);
    for (const i of linesOf(o)) {
      const c = bump(categories, categoryName(i.c), () => ({ name: categoryName(i.c), units: 0, total: 0 }));
      if (!o.remake) c.units += unitsOf(i);
      if (whole) c.total += (num(i.p) * num(i.q) * num(o.total)) / whole;
    }
  }

  const services = new Map();
  for (const o of orders) {
    const s = bump(services, text(o.svc, 20) || 'Not noted', () => ({ name: text(o.svc, 20) || 'Not noted', orders: 0, total: 0 }));
    if (isOrder(o)) s.orders += 1;
    s.total += num(o.total);
  }
  const byTotal = (map) => [...map.values()].map((x) => ({ ...x, total: r2(x.total) })).sort((a, b) => b.total - a.total);

  const open = daily.filter((d) => d.records);
  const best = (list, f) => list.reduce((a, b) => (!a || f(b) > f(a) ? b : a), null);
  const totals = {
    orders: orders.filter(isOrder).length,
    remakes: orders.filter((o) => o.remake).length,
    changes: orders.filter((o) => o.adj).length,
    ...money(orders),
    fees: r2(sum(orders, (o) => o.fee)), // what website customers paid for delivery: in net and total, not in menu
    expenses: r2(sum(lines, (e) => e.amount)),
  };
  return {
    from,
    to,
    openDay: openDay >= from && openDay <= to ? openDay : '',
    totals,
    daily,
    payments,
    categories: byTotal(categories),
    services: byTotal(services),
    items: itemFigures(orders),
    discounts: discountFigures(orders),
    expenses: lines,
    salesDays: open.length,
    average: open.length ? r2(totals.total / open.length) : 0,
    bestDay: best(open, (d) => d.total),
    worstDay: best(open, (d) => -d.total),
    topExpenseDay: best(daily.filter((d) => d.expenses), (d) => d.expenses),
  };
};

module.exports = { buildFigures, PAYMENTS };
