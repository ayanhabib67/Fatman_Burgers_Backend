/*
 * A till record before and after, in plain words (1 Jan 2027).
 * describe(kind, was, now, names) -> { text, details: [{ k, from, to }], bad }
 * `names.stock` and `names.vendors` are Maps from id to name.
 */
const num = (v) => Number(v) || 0;
const gone = (d) => Boolean(d) && (d.deleted === true || String(d.deleted || '') === 'true');
const pkr = (v) => `PKR ${num(v).toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
const no = (v) => `#${String(Math.max(0, Math.floor(num(v)))).padStart(4, '0')}`;
const qty = (v) => String(Math.round(num(v) * 1000) / 1000);

const itemText = (i) => {
  const mods = (i.mods || []).map((m) => m.n).join(', ');
  return `${i.cancel ? '−' : ''}${qty(i.q)} × ${i.n}${mods ? ` (${mods})` : ''}${i.free ? ' free' : ''}`;
};
const itemsText = (o) => (Array.isArray(o?.items) ? o.items : []).filter(Boolean).map(itemText).join(', ');
const recipeName = (id) => String(id || '').split('|').pop();

const shown = (v) => {
  if (v == null || v === '') return '';
  if (v === true) return 'yes';
  if (v === false) return 'no';
  return typeof v === 'object' ? JSON.stringify(v).slice(0, 200) : String(v).slice(0, 300);
};

/* label, what to read, how to show it */
const diff = (was, now, fields) => {
  const out = [];
  for (const [label, read, show = shown] of fields) {
    const a = was ? read(was) : undefined;
    const b = read(now);
    if (JSON.stringify(a ?? null) === JSON.stringify(b ?? null)) continue;
    const from = was && a != null ? show(a) : '';
    const to = b != null ? show(b) : '';
    if (from === to && !to) continue;
    out.push({ k: label, from: from === to ? '' : from, to });
  }
  return out;
};
const f = (key) => (d) => d[key];

const ORDER = [
  ['Items', (o) => itemsText(o)],
  ['Discount', (o) => num(o.discount), pkr],
  ['Discount %', (o) => num(o.discountPct), (v) => `${v}%`],
  ['Total', (o) => num(o.total), pkr],
  ['Payment', (o) => o.payment || 'Unpaid'],
  ['Customer', f('customer')],
  ['Phone', f('phone')],
  ['Table', f('table')],
  ['Waiter', f('waiter')],
  ['Note', f('note')],
];

const order = (was, o) => {
  const n = no(o.no);
  if (!was) {
    const details = diff(null, o, ORDER).filter((d) => !d.k.startsWith('Discount') || num(o.discount));
    if (o.adj) return { text: `Changed paid order ${no(o.adj.no)}, ${num(o.total) < 0 ? `${pkr(-o.total)} given back` : `${pkr(o.total)} more`}${o.adj.why ? `: ${o.adj.why}` : ''}`, details, bad: num(o.total) < 0 };
    if (o.remake) return { text: `Made items of order ${no(o.remake.no)} again${o.remake.why ? `: ${o.remake.why}` : ''}`, details };
    return { text: `New order ${n}, ${pkr(o.total)}, ${o.payment || 'Unpaid'}`, details };
  }
  const details = diff(was, o, ORDER);
  const has = (k) => details.some((d) => d.k === k);
  const settled = o.credit?.paid && !was.credit?.paid;
  const last = (o.edits || []).slice(-1)[0];
  const edited = (o.edits || []).length && JSON.stringify(last) !== JSON.stringify((was.edits || []).slice(-1)[0]);
  const why = edited && last?.why ? `: ${last.why}` : '';
  let text = `Updated order ${n}`;
  if (settled) text = `Settled the staff credit of ${o.credit.name || 'order'} ${n}, ${o.credit.paid.by === 'Salary' ? 'cut from salary' : 'in cash'}`;
  else if (has('Payment') && (was.payment || 'Unpaid') === 'Unpaid') text = `Took payment for order ${n}, ${pkr(o.total)}, ${o.payment}`;
  else if (has('Payment')) text = `Changed how order ${n} was paid`;
  else if (has('Items') || edited) text = `Changed order ${n}${why}`;
  else if (has('Discount') || has('Discount %')) text = `Changed the discount on order ${n}`;
  else if (o.servedAt && !was.servedAt) text = `Served order ${n}`;
  else if (!o.servedAt && was.servedAt) text = `Put order ${n} back on the pass`;
  else if (o.bill && o.bill !== was.bill) text = `Asked for the bill of order ${n}`;
  return { text, details, bad: !has('Payment') && num(o.total) < num(was.total) };
};

const EXPENSE = [
  ['Name', f('name')],
  ['Amount', f('amount'), pkr],
  ['Items', (e) => (Array.isArray(e.items) ? e.items.map((i) => `${i.n} ${num(i.a)}`).join(', ') : undefined)],
  ['Quantity', f('q'), qty],
  ['Supplier', f('sup')],
  ['From the drawer', (e) => e.till !== false],
  ['Day', f('iso')],
];

const MOVE = { count: 'Counted', waste: 'Recorded waste of', use: 'Took for the shop', in: 'Added stock made here' };
const DAY = [
  ['Opening cash', f('opening'), pkr],
  ['Cash counted', f('counted'), pkr],
  ['Cash expected', f('expected'), pkr],
  ['Note', f('note')],
];
const STOCK = [
  ['Name', f('name')],
  ['Unit', f('unit')],
  ['Pack size', f('pack')],
  ['Cost', f('cost')],
  ['Warn when below', f('low')],
];

/* add / change / remove, for the kinds that are simple lists */
const listed = (what, name, fields) => (was, now) => {
  const back = gone(was) && !gone(now);
  if (gone(now)) return { text: `Removed ${what} ${name(now)}`, details: diff(null, was || now, fields), bad: true };
  return { text: `${!was || back ? 'Added' : 'Changed'} ${what} ${name(now)}`, details: diff(back ? null : was, now, fields) };
};

const KINDS = {
  orders: order,
  voided: (was, o) => ({
    text: `Voided order ${no(o.no)}, ${pkr(o.total)}${o.reason ? `: ${o.reason}` : ''}`,
    details: [{ k: 'Items', from: '', to: itemsText(o) }, { k: 'Payment', from: '', to: o.payment || 'Unpaid' }],
    bad: true,
  }),
  expenses: listed('expense', (x) => `${x.name}, ${pkr(x.amount)}`, EXPENSE),
  customItems: listed('menu item', (x) => x.n, [['Price', f('p'), pkr], ['Cost', f('k'), pkr]]),
  accounts: listed('account', (x) => x.name, [['Name', f('name')]]),
  days: (was, d) => {
    const closed = d.counted != null && (d.counted !== was?.counted || d.closedAt !== was?.closedAt);
    const opened = d.opening != null && d.opening !== was?.opening;
    const text = closed ? `${was?.counted != null ? 'Closed again' : 'Closed'} the day ${d.iso}, ${pkr(d.counted)} counted` : opened ? `Set opening cash for ${d.iso}, ${pkr(d.opening)}` : `Updated the day ${d.iso}`;
    return { text, details: diff(was, d, DAY) };
  },
  moves: (was, m) => {
    const what = m.adv ? `advance to ${m.adv}` : m.sir ? 'money for Sheraz' : num(m.amount) < 0 ? 'cash out' : 'cash in';
    const more = !m.adv && !m.sir && m.reason ? `: ${m.reason}` : '';
    const details = diff(was, m, [['Amount', (x) => Math.abs(num(x.amount)), pkr], ['Reason', f('reason')], ['Day', f('iso')]]);
    if (gone(m)) return { text: `Removed ${what}, ${pkr(Math.abs(num(m.amount)))}${more}`, details: [], bad: true };
    return { text: `${was ? 'Changed' : 'Recorded'} ${what}, ${pkr(Math.abs(num(m.amount)))}${more}`, details };
  },
  stock: listed('stock item', (x) => x.name || `no. ${x.id}`, STOCK),
  recipes: (was, r, names) =>
    listed('the recipe of', (x) => recipeName(x.id), [
      ['Recipe', (x) => (x.lines || []).map((l) => `${names.stock.get(String(l.s)) || `item ${l.s}`} ${qty(l.q)}`).join(', ')],
    ])(was, r),
  stockmoves: (was, m, names) => {
    const item = names.stock.get(String(m.s)) || `item ${m.s}`;
    const details = diff(was, m, [['Quantity', f('q'), qty], ['Note', f('note')], ['Day', f('iso')]]);
    if (gone(m)) return { text: `Removed a stock entry of ${item}, ${qty(m.q)}`, details: [], bad: true };
    return { text: `${was ? 'Changed a stock entry:' : MOVE[m.kind] || 'Recorded'} ${item}, ${qty(m.q)}`, details };
  },
  vendors: (was, v) =>
    listed('shelf vendor', (x) => x.name, [
      ['Name', f('name')],
      ['Shop share', f('cut')],
      ['Items', (x) => (x.items || []).filter((i) => !gone(i)).map((i) => `${i.n} ${num(i.p)}`).join(', ')],
    ])(was, v),
  vendormoves: (was, m, names) => {
    const who = names.vendors.get(String(m.v)) || 'a vendor';
    if (gone(m)) return { text: `Removed a shelf entry of ${who}`, details: [], bad: true };
    const count = (m.lines || []).reduce((n, l) => n + num(l.q), 0);
    const text = m.kind === 'settle' ? `Settled with ${who} for the week of ${m.week}, ${pkr(m.amount)}` : `${m.kind === 'return' ? 'Returned' : 'Took in'} ${count} shelf items, ${who}`;
    return { text, details: diff(was, m, [['Note', f('note')]]) };
  },
  people: (was, p) => listed(p.role === 'staff' ? 'staff credit name' : 'waiter', (x) => x.name, [['Name', f('name')]])(was, p),
  outs: (was, x) =>
    gone(x) ? { text: `Put ${recipeName(x.key)} back on sale`, details: [] } : { text: `Marked ${recipeName(x.key)} out of stock`, details: [] },
  signoffs: (was, s) => ({
    text: `Signed off ${s.name}'s shift of ${s.iso}`,
    details: diff(was, s, [['Orders', f('orders')], ['Cash', f('cash'), pkr], ['Card', f('card'), pkr], ['Unpaid', f('unpaid'), pkr]]),
  }),
};

const describe = (kind, was, now, names) => {
  const say = KINDS[kind];
  return { bad: false, ...(say ? say(was, now || {}, names) : { text: `Changed ${kind}`, details: [] }) };
};

module.exports = { describe, diff, shown, pkr, KINDS };
