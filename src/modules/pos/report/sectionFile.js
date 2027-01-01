const { pdfFile, n0, pct } = require('./pdfKit');
const { sheet, book, N, P, D } = require('./xlsx');
const { dayText, shortDay, periodText, madeText, count } = require('./words');

/* One section (sections.js) as a file. `s` also carries { name, from, to, openDay, madeAt }. */
const notes = (s, made) =>
  [
    s.hr ? '' : 'Amounts are in Rs. A business day runs from 4 AM to 4 AM.',
    s.openDay ? `${dayText(s.openDay)} is not over yet, so its figures can still change.` : '',
    ...(s.notes || []),
    made ? `Made on ${madeText(s.madeAt)}.` : '',
  ]
    .filter(Boolean)
    .join(' ');

const q0 = (v) => (Number(v) ? (Math.round(Number(v) * 100) / 100).toLocaleString('en-US') : '-');
const kindOf = (c) => c[2].replace('+', '');
const adds = (c) => c[2].endsWith('+');
const total = (rows, i) => rows.reduce((n, r) => n + (Number(r[i]) || 0), 0);
const say = (v, kind) => {
  if (v == null || v === '') return '';
  if (kind === 'd') return dayText(v);
  if (kind === 's') return shortDay(v);
  if (typeof v !== 'number') return v;
  return kind === 'n' ? n0(v) : kind === 'q' ? q0(v) : kind === 'p' ? (v ? pct(v, 1) : '-') : String(v);
};
const cardText = ([, v, unit]) =>
  unit === 'Rs' ? `Rs ${n0(v)}` : unit === '%' ? pct(v, 1) : `${q0(v) === '-' ? '0' : q0(v)}${unit ? ` ${unit}` : ''}`;

const sectionPdf = (s) =>
  pdfFile(`Fatman Burgers, ${s.name}, ${periodText(s.from, s.to)}`, 'report', ({ top, cards, heading, table, say: words }) => {
    top(`Fatman Burgers: ${s.name}`, periodText(s.from, s.to), notes(s, true));
    cards(s.cards.map((c) => [c[0], cardText(c)]));
    for (const t of s.tables) {
      heading(t.title, t.note, 110);
      if (!t.rows.length) {
        words('Nothing in this period.');
        continue;
      }
      table(
        t.cols.map((c) => [c[0], c[1], ...('nqp'.includes(kindOf(c)) ? ['right'] : [])]),
        t.rows.map((r) => r.map((v, i) => say(v, kindOf(t.cols[i])))),
        t.cols.some(adds) ? t.cols.map((c, i) => (i ? (adds(c) ? say(total(t.rows, i), kindOf(c)) : '') : 'Total')) : null,
        { size: t.cols.length > 7 ? 7.8 : 8.3, h: 15, wrap: t.wrap ?? -1 }
      );
    }
  });

const FORMAT = { n: N, q: '#,##0.##;-#,##0.##;"-"', p: P, d: D, s: D };
const sectionXlsx = (s) => {
  const when = periodText(s.from, s.to);
  return book([
    sheet('Summary', `Fatman Burgers: ${s.name}, ${when}`, notes(s, true), [['Item', 34], ['Amount', 18, '#,##0.##'], ['Unit', 10]], s.cards.map(([name, v, unit]) => [name, unit === '%' ? Math.round(v * 1000) / 10 : v, unit || ''])),
    ...s.tables.map((t) =>
      sheet(t.name, `${t.title}, ${when}`, t.note || count(t.rows.length, 'row'),
        t.cols.map((c) => [c[0], Math.max(11, Math.round(c[1] * 1.1) + 3), FORMAT[kindOf(c)]]), t.rows,
        { sums: t.cols.flatMap((c, i) => (adds(c) ? [i] : [])), landscape: t.cols.length > 6 })
    ),
  ]);
};

module.exports = { sectionPdf, sectionXlsx };
