const { default: writeExcelFile } = require('write-excel-file/node');
const { periodText, madeText, ratesText, orderNo, dayText, count, notesOf } = require('./words');

const NAVY = '#1f3a5f';
const BAND = '#e8edf3';
const N = '#,##0;(#,##0);"-"';
const P = '0.0%';
const D = 'ddd d mmm yyyy';
const col = (i) => String.fromCharCode(65 + i);

/* a cell: text stays text even when it starts with "=", so a typed name can never run as a formula */
const make = (v, format, style = {}) => {
  if (v == null || v === '') return { ...style };
  if (format === D) return { value: new Date(`${v}T00:00:00Z`), type: Date, format: D, align: 'left', ...style };
  if (typeof v === 'number') return { value: v, type: Number, format: format || N, ...style };
  if (v.sum) return { formula: v.sum, value: v.value, type: Number, format: format || N, ...style };
  return { value: String(v), type: String, ...style };
};

/* cols: [title, width, format]; total: 'sum' columns are added up by Excel itself */
const sheet = (name, title, note, cols, rows, { sums = [], sticky = 1, landscape = false } = {}) => {
  const first = 5;
  const last = first + rows.length - 1;
  const total = { fontWeight: 'bold', backgroundColor: BAND, topBorderStyle: 'thin', topBorderColor: NAVY };
  return {
    sheet: name,
    columns: cols.map((c) => ({ width: c[1] })),
    stickyRowsCount: 4,
    stickyColumnsCount: sticky,
    orientation: landscape ? 'landscape' : 'portrait',
    showGridLines: false,
    data: [
      [{ value: title, type: String, fontWeight: 'bold', fontSize: 14, textColor: NAVY }],
      [{ value: note, type: String, fontStyle: 'italic', fontSize: 9, textColor: '#595959' }],
      [],
      cols.map((c, i) => ({ value: c[0], type: String, fontWeight: 'bold', textColor: '#ffffff', backgroundColor: NAVY, wrap: true, alignVertical: 'center', align: i && c[2] && c[2] !== D ? 'right' : 'left' })),
      ...rows.map((r) => r.map((v, i) => make(v, cols[i][2]))),
      ...(sums.length && rows.length
        ? [cols.map((c, i) =>
            sums.includes(i)
              ? make({ sum: `SUM(${col(i)}${first}:${col(i)}${last})`, value: rows.reduce((n, r) => n + (Number(r[i]) || 0), 0) }, c[2], total)
              : make(i ? '' : 'Total', '', total))]
        : []),
    ],
  };
};

const book = (sheets) => writeExcelFile(sheets, { fontFamily: 'Arial', fontSize: 10 }).toBuffer();

const reportXlsx = async (f) => {
  const t = f.totals;
  const d = f.discounts;
  const when = periodText(f.from, f.to);
  const summary = [
    ['Orders', t.orders, ''],
    ['Menu price of everything sold', t.menu, ''],
    ['Less discounts', t.discount, `${count(d.list.length, 'order')} had a discount`],
    ...(t.fees ? [['Delivery charges', t.fees, 'Website deliveries']] : []),
    ['Sales before tax', t.net, ''],
    ['Tax', t.tax, 'On the menu price, before the discount'],
    ['Total sales with tax', t.total, ''],
    ...f.payments.map((p) => [`Paid by: ${p.name}`, p.total, 'With tax']),
    ['Total expenses', t.expenses, 'Not taken off sales'],
    ...f.services.map((s) => [s.name, s.total, count(s.orders, 'order')]),
    ['Items sold', f.items.units, f.items.inDeals ? `and ${f.items.inDeals} inside deals` : ''],
    ['Average sales a day with tax', f.average, `Over ${count(f.salesDays, 'day')} with sales`],
    ...(f.bestDay ? [['Highest sales day', f.bestDay.total, dayText(f.bestDay.day)], ['Lowest sales day', f.worstDay.total, dayText(f.worstDay.day)]] : []),
    ...(f.topExpenseDay ? [['Highest expense day', f.topExpenseDay.expenses, dayText(f.topExpenseDay.day)]] : []),
  ];
  const sheets = [
    sheet('Summary', `Fatman Burgers: sales report, ${when}`, `${notesOf(f).join(' ')} Made on ${madeText(f.madeAt)}.`, [['Item', 38], ['Amount', 16, N], ['Note', 44]], summary),
    sheet('Daily', `Day by day, ${when}`, 'Payment columns include tax.',
      [['Date', 18, D], ['Orders', 9, N], ['Menu price', 13, N], ['Discount', 12, N], ['Sales before tax', 14, N], ['Tax', 12, N], ['Total with tax', 14, N], ...f.payments.map((p) => [p.name, 14, N]), ['Expenses', 13, N]],
      f.daily.map((x) => [x.day, x.orders, x.menu, x.discount, x.net, x.tax, x.total, ...f.payments.map((p) => x.pay[p.key]), x.expenses]),
      { sums: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], landscape: true }),
    sheet('Items', `Every item sold, ${when}`, 'At menu price with add-ons, before tax. A deal counts once as a deal; what it holds is under "Inside deals".',
      [['Item', 36], ['Category', 16], ['Sold', 10, N], ['Inside deals', 12, N], ['Menu price', 14, N], ['Discount', 13, N], ['After discount', 14, N]],
      f.items.groups.flatMap((g) => g.items.map((i) => [i.name, i.category, i.alone, i.inDeals, i.amount, i.discount, i.amount - i.discount])),
      { sums: [2, 3, 4, 5, 6] }),
    sheet('Add-ons', `Add-ons put on items, ${when}`, "Their price is already in the item's amount on the Items sheet.", [['Add-on', 30], ['Quantity', 12, N], ['Amount', 14, N]],
      f.items.addons.map((a) => [a.name, a.units, a.amount]), { sums: [1, 2] }),
    sheet('Payment methods', `Sales and tax by payment method, ${when}`, 'The till works out tax on the menu price, before the discount.',
      [['Payment', 20], ['Orders', 10, N], ['Discount', 13, N], ['Sales before tax', 16, N], ['Tax rate', 12], ['Tax', 13, N], ['Total with tax', 16, N]],
      f.payments.map((p) => [p.name, p.orders, p.discount, p.net, ratesText(p.rates), p.tax, p.total]), { sums: [1, 2, 3, 5, 6] }),
    sheet('Categories', `Sales by category, ${when}`, "With tax. Each order's discount and tax are shared over its items.", [['Category', 24], ['Quantity', 12, N], ['Sales with tax', 16, N], ['Share', 10, P]],
      f.categories.map((c) => [c.name, c.units, c.total, t.total ? c.total / t.total : 0]), { sums: [1, 2] }),
    sheet('Discounts', `Every order with a discount, ${when}`, '"Order made by" is who rang the order. The till does not record who approved the discount.',
      [['Date', 18, D], ['Order', 10], ['Customer', 30], ['Kind', 24], ['Card', 34], ['Rate', 9, P], ['Menu price', 13, N], ['Discount', 13, N], ['Order made by', 18]],
      d.list.map((x) => [x.day, orderNo(x.no), x.customer, x.kind, x.card, x.pct / 100, x.menu, x.discount, x.by]), { sums: [6, 7], landscape: true }),
    sheet('Discounts by customer', `Who got how much discount, ${when}`, 'By the name typed on the order. "Walk-in" is an order with no name.',
      [['Customer', 34], ['Orders', 10, N], ['Menu price', 14, N], ['Discount', 14, N], ['Average', 10, P]],
      d.byCustomer.map((x) => [x.customer, x.orders, x.menu, x.discount, x.menu ? x.discount / x.menu : 0]), { sums: [1, 2, 3] }),
    sheet('Expenses', `Every expense, ${when}`, 'Names are as typed in the till.',
      [['Date', 18, D], ['Item', 46], ['Amount', 14, N], ['Paid from the till', 12], ['Logged by', 18]],
      f.expenses.map((e) => [e.day, e.name, e.amount, e.till ? 'Yes' : 'No', e.by]), { sums: [2] }),
  ];
  return book(sheets);
};

module.exports = { reportXlsx, sheet, book, N, P, D };
