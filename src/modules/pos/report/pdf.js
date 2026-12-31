const PDFDocument = require('pdfkit');
const { dayText, shortDay, periodText, madeText, ratesText, orderNo, count, notesOf } = require('./words');

const INK = '#1a1a1a';
const NAVY = '#1f3a5f';
const SOFT = '#5b6470';
const LINE = '#d5dbe3';
const BAND = '#e8edf3';
const M = 40; // page margin
const FOOT = 34;

/* The PDF's own fonts hold Latin letters only: anything else a name has is shown as ? (Excel keeps it). */
const latin = (v) =>
  String(v ?? '')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .normalize('NFC')
    .replace(/[^\x20-\x7e\xa0-\xff–—•…]+/g, '?');
const n0 = (v) => {
  const n = Math.round(Number(v) || 0);
  return n ? n.toLocaleString('en-US') : '-';
};
const pct = (part, whole) => (whole ? `${((part / whole) * 100).toFixed(1)}%` : '-');

const reportPdf = (f) =>
  new Promise((resolve, reject) => {
    const title = `Fatman Burgers, ${periodText(f.from, f.to)}`;
    const doc = new PDFDocument({ size: 'A4', margins: { top: M, left: M, right: M, bottom: 0 }, bufferPages: true, info: { Title: `${title}: sales report` } });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const width = doc.page.width - 2 * M;
    const bottom = doc.page.height - M - FOOT / 2;
    let y = M;
    const font = (bold, size, color = INK) => doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(size).fillColor(color);
    const page = () => {
      doc.addPage();
      y = M;
    };
    const room = (h) => {
      if (y + h > bottom) page();
    };

    /* one line in a cell, shortened when it does not fit */
    const cell = (value, x, w, align) => {
      let s = latin(value);
      if (doc.widthOfString(s) > w) {
        while (s && doc.widthOfString(`${s}…`) > w) s = s.slice(0, -1);
        s = `${s.trimEnd()}…`;
      }
      const left = align === 'right' ? x + w - doc.widthOfString(s) : x;
      doc.text(s, left, y + 4, { lineBreak: false });
    };

    const heading = (words, note = '', keep = 80) => {
      room(keep);
      font(true, 13, NAVY).text(latin(words), M, y, { width });
      y = doc.y + 2;
      if (note) {
        font(false, 8.5, SOFT).text(latin(note), M, y, { width });
        y = doc.y;
      }
      y += 6;
    };

    /* cols: [title, share of the width, 'right'?]; rows: arrays, or { band: [...] } for a sub-heading or subtotal */
    const table = (cols, rows, total, { size = 8.5, h = 16 } = {}) => {
      const shares = cols.reduce((n, c) => n + c[1], 0);
      const at = [];
      let x = M;
      for (const c of cols) {
        const w = (c[1] / shares) * width;
        at.push([x + 5, w - 10, c[2] || 'left']);
        x += w;
      }
      const line = (cells) => cells.forEach((v, i) => v !== '' && v != null && cell(v, ...at[i]));
      const head = () => {
        doc.rect(M, y, width, h + 1).fill(NAVY);
        font(true, size, '#ffffff');
        line(cols.map((c) => c[0]));
        y += h + 1;
      };
      room(h * 3);
      head();
      const next = (need) => {
        if (y + need <= bottom) return;
        page();
        head();
      };
      rows.forEach((r) => {
        const band = r.band;
        next(band ? h * 2 : h); // a sub-heading is not left alone at the foot of a page
        if (band) doc.rect(M, y, width, h).fill(BAND);
        font(Boolean(band), size);
        line(band || r);
        doc.moveTo(M, y + h).lineTo(M + width, y + h).lineWidth(0.4).strokeColor(LINE).stroke();
        y += h;
      });
      if (total) {
        next(h + 1);
        doc.rect(M, y, width, h + 1).fill(BAND);
        doc.moveTo(M, y).lineTo(M + width, y).lineWidth(1).strokeColor(NAVY).stroke();
        font(true, size, NAVY);
        line(total);
        y += h + 1;
      }
      y += 16;
    };
    const R = 'right';
    const t = f.totals;
    const d = f.discounts;

    /* ---- page 1: the period at a glance, then day by day ---- */
    font(true, 19, NAVY).text('Fatman Burgers: sales report', M, y);
    y = doc.y + 2;
    font(true, 11).text(periodText(f.from, f.to), M, y);
    y = doc.y + 2;
    font(false, 8.5, SOFT).text(latin(`${notesOf(f).join(' ')} Made on ${madeText(f.madeAt)}.`), M, y, { width });
    y = doc.y + 10;
    const cards = [['Sales before tax', t.net], ['Tax', t.tax], ['Total sales with tax', t.total], ['Discounts given', t.discount], ['Expenses', t.expenses]];
    const cw = (width - 8 * (cards.length - 1)) / cards.length;
    cards.forEach(([name, v], i) => {
      const x = M + i * (cw + 8);
      doc.roundedRect(x, y, cw, 42, 4).fill(BAND);
      font(false, 7.5, SOFT).text(name, x + 7, y + 8, { lineBreak: false });
      font(true, 11.5, NAVY).text(`Rs ${n0(v)}`, x + 7, y + 21, { lineBreak: false });
    });
    y += 58;

    heading('Day by day: sales, tax, discounts and expenses');
    table(
      [['Date', 15], ['Orders', 9, R], ['Discounts', 13, R], ['Sales before tax', 16, R], ['Tax', 12, R], ['Total with tax', 16, R], ['Expenses', 14, R]],
      f.daily.map((x) => [dayText(x.day), n0(x.orders), n0(x.discount), n0(x.net), n0(x.tax), n0(x.total), n0(x.expenses)]),
      ['Total', n0(t.orders), n0(t.discount), n0(t.net), n0(t.tax), n0(t.total), n0(t.expenses)],
      { size: 8.2, h: 15 }
    );

    page();
    heading('Day by day: how customers paid', 'Amounts include tax.');
    table(
      [['Date', 15], ...f.payments.map((p) => [p.name, 14, R]), ['Total with tax', 15, R]],
      f.daily.map((x) => [dayText(x.day), ...f.payments.map((p) => n0(x.pay[p.key])), n0(x.total)]),
      ['Total', ...f.payments.map((p) => n0(p.total)), n0(t.total)],
      { size: 8.2, h: 15 }
    );

    heading('Sales and tax by payment method', 'The till works out tax on the menu price, before the discount.', 150);
    table(
      [['Payment', 16], ['Orders', 9, R], ['Discounts', 13, R], ['Sales before tax', 16, R], ['Tax rate', 11, R], ['Tax', 12, R], ['Total with tax', 16, R]],
      f.payments.map((p) => [p.name, n0(p.orders), n0(p.discount), n0(p.net), ratesText(p.rates), n0(p.tax), n0(p.total)]),
      ['Total', n0(t.orders), n0(t.discount), n0(t.net), '', n0(t.tax), n0(t.total)]
    );
    heading('Sales by category', "With tax. Each order's discount and tax are shared over its items.", 150);
    table(
      [['Category', 30], ['Quantity', 14, R], ['Sales with tax', 20, R], ['Share', 12, R]],
      f.categories.map((c) => [c.name, n0(c.units), n0(c.total), pct(c.total, t.total)]),
      ['Total', n0(f.items.units), n0(t.total), '']
    );

    /* ---- items ---- */
    heading('Items sold: every item', 'Most sold first. A deal counts once as a deal; what it holds is under "Inside deals". Amounts are at menu price, with add-ons, before tax.');
    table(
      [['Item', 36], ['Sold', 9, R], ['Inside deals', 13, R], ['Menu price', 15, R], ['Discount', 13, R], ['After discount', 15, R]],
      f.items.groups.flatMap((g) => [
        { band: [g.category, n0(g.alone), n0(g.inDeals), n0(g.amount), n0(g.discount), n0(g.amount - g.discount)] },
        ...g.items.map((i) => [`   ${i.name}`, n0(i.alone), n0(i.inDeals), n0(i.amount), n0(i.discount), n0(i.amount - i.discount)]),
      ]),
      ['Total', n0(f.items.units), n0(f.items.inDeals), n0(t.menu), n0(t.discount), n0(t.menu - t.discount)]
    );
    if (f.items.kinds.length) {
      heading('Burgers by kind', '', 100);
      const k = f.items.kinds;
      const all = (key) => k.reduce((n, x) => n + x[key], 0);
      table(
        [['Kind', 30], ['Single', 12, R], ['Double', 12, R], ['Sold', 12, R], ['Inside deals', 14, R]],
        k.map((x) => [x.name, n0(x.single), n0(x.double), n0(x.single + x.double), n0(x.inDeals)]),
        ['Total', n0(all('single')), n0(all('double')), n0(all('single') + all('double')), n0(all('inDeals'))]
      );
    }
    if (f.items.addons.length) {
      heading('Add-ons put on items', "Their price is already in the item's amount above.", 90);
      table([['Add-on', 40], ['Quantity', 14, R], ['Amount', 16, R]], f.items.addons.map((a) => [a.name, n0(a.units), n0(a.amount)]));
    }

    /* ---- discounts ---- */
    page();
    const share = pct(t.discount, t.menu);
    heading('Discounts given', `Rs ${n0(t.discount)} on ${count(d.list.length, 'order')}, ${share} of the menu price of everything sold.`);
    if (!d.list.length) {
      font(false, 9, SOFT).text('No discounts in this period.', M, y);
      y = doc.y + 14;
    } else {
      table(
        [['Kind of discount', 32], ['Rate', 10, R], ['Orders', 10, R], ['Menu price', 16, R], ['Discount', 16, R]],
        d.byKind.map((x) => [x.kind, x.pct ? `${x.pct}%` : '-', n0(x.orders), n0(x.menu), n0(x.discount)]),
        ['Total', '', n0(d.list.length), n0(d.list.reduce((n, x) => n + x.menu, 0)), n0(d.total)]
      );
      const TOP = 20;
      const more = d.byCustomer.length - TOP;
      heading(
        more > 0 ? `Who got the most: top ${TOP} names` : 'Who got a discount',
        `By the name typed on the order; "Walk-in" is an order with no name.${more > 0 ? ` The other ${more} names are in the order list below and in the Excel file.` : ''}`,
        100
      );
      table(
        [['Customer', 36], ['Orders', 10, R], ['Menu price', 16, R], ['Discount', 16, R], ['Average', 11, R]],
        d.byCustomer.slice(0, TOP).map((x) => [x.customer, n0(x.orders), n0(x.menu), n0(x.discount), pct(x.discount, x.menu)])
      );
      heading('Every order with a discount', '"Order made by" is who rang the order. The till does not record who approved the discount.', 100);
      table(
        [['Date', 10], ['Order', 9], ['Customer', 27], ['Kind', 22], ['Rate', 7, R], ['Menu price', 12, R], ['Discount', 11, R], ['Order made by', 15]],
        d.list.map((x) => [shortDay(x.day), orderNo(x.no), x.customer, x.kind, x.pct ? `${x.pct}%` : '-', n0(x.menu), n0(x.discount), x.by || '-']),
        ['Total', '', '', '', '', n0(d.list.reduce((n, x) => n + x.menu, 0)), n0(d.total), ''],
        { size: 7.8, h: 13.5 }
      );
    }

    /* ---- expenses ---- */
    page();
    heading('Expenses: every entry, day by day', 'Names are as typed in the till.');
    const spent = f.daily.filter((x) => x.expenseLines.length);
    if (spent.length) {
      table(
        [['Item', 46], ['Paid from the till', 16], ['Logged by', 16], ['Amount', 14, R]],
        spent.flatMap((x) => [
          { band: [dayText(x.day), '', '', n0(x.expenses)] },
          ...x.expenseLines.map((e) => [`   ${e.name}`, e.till ? 'Yes' : 'No', e.by || '-', n0(e.amount)]),
        ]),
        ['Total expenses', '', '', n0(t.expenses)],
        { size: 8.2, h: 14.5 }
      );
    } else {
      font(false, 9, SOFT).text('No expenses in this period.', M, y);
    }

    /* ---- the last page: all totals ---- */
    page();
    heading(`Total summary: ${periodText(f.from, f.to)}`, notesOf(f).join(' '));
    const two = (name, rows, total) => table([[name, 70], ['Amount', 30, R]], rows, total, { size: 8.5, h: 14.5 });
    two('Sales', [
      ['Menu price of everything sold', n0(t.menu)],
      ['Less discounts', n0(t.discount)],
      ...(t.fees ? [['Delivery charges', n0(t.fees)]] : []),
      { band: ['Sales before tax', n0(t.net)] },
      ['Tax', n0(t.tax)],
    ], ['Total sales with tax', n0(t.total)]);
    two('How customers paid (with tax)', f.payments.map((p) => [p.name, n0(p.total)]), ['Total sales with tax', n0(t.total)]);
    two('Tax by payment method', f.payments.map((p) => [`${p.name} (${p.rates.length ? ratesText(p.rates) : 'no tax'})`, n0(p.tax)]), ['Total tax', n0(t.tax)]);
    const best = f.items.groups.flatMap((g) => g.items).sort((a, b) => b.alone - a.alone)[0];
    two('Other figures', [
      { band: ['Total expenses', n0(t.expenses)] },
      [`Discounts, ${count(d.list.length, 'order')} (${share} of menu price)`, n0(t.discount)],
      ['Orders', n0(t.orders)],
      ...f.services.map((s) => [`${s.name}: ${count(s.orders, 'order')}`, n0(s.total)]),
      ['Items sold', n0(f.items.units)],
      ...(best ? [[`Most sold item: ${best.name}`, n0(best.alone)]] : []),
      [`Average sales a day with tax, over ${count(f.salesDays, 'day')} with sales`, n0(f.average)],
      ...(f.bestDay ? [[`Highest sales day: ${dayText(f.bestDay.day)}`, n0(f.bestDay.total)], [`Lowest sales day: ${dayText(f.worstDay.day)}`, n0(f.worstDay.total)]] : []),
      ...(f.topExpenseDay ? [[`Highest expense day: ${dayText(f.topExpenseDay.day)}`, n0(f.topExpenseDay.expenses)]] : []),
    ]);

    const { count: pages } = doc.bufferedPageRange();
    for (let i = 0; i < pages; i++) {
      doc.switchToPage(i);
      const fy = doc.page.height - FOOT;
      font(false, 8, SOFT);
      doc.text(title, M, fy, { lineBreak: false });
      const s = `Page ${i + 1} of ${pages}`;
      doc.text(s, M + width - doc.widthOfString(s), fy, { lineBreak: false });
    }
    doc.end();
  });

module.exports = { reportPdf };
