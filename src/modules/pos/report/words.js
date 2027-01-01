/* Dates and labels, written the same way in the PDF and in Excel. */
const at = (day) => new Date(`${day}T00:00:00Z`);
const fmt = (options) => new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', ...options });
const DAY = fmt({ day: 'numeric' });
const DAY_MONTH = fmt({ day: 'numeric', month: 'short' });
const WEEKDAY = fmt({ weekday: 'short' });
const FULL = fmt({ day: 'numeric', month: 'long', year: 'numeric' });
const STAMP = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Karachi', day: 'numeric', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true,
});

const dayText = (day) => `${DAY_MONTH.format(at(day))}, ${WEEKDAY.format(at(day))}`;
const shortDay = (day) => DAY_MONTH.format(at(day));
const periodText = (from, to) => {
  if (from === to) return FULL.format(at(from));
  if (from.slice(0, 7) === to.slice(0, 7)) return `${DAY.format(at(from))} to ${FULL.format(at(to))}`;
  return `${FULL.format(at(from))} to ${FULL.format(at(to))}`;
};
const madeText = (ms) => STAMP.format(new Date(ms)).replace(/\b[ap]m\b/i, (x) => x.toUpperCase());
const ratesText = (rates) => (rates.length ? rates.map((r) => `${r}%`).join(', ') : 'none');
const orderNo = (no) => `#${String(no).padStart(4, '0')}`;
const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/* What a reader must know to trust the figures; both files print it. */
const notesOf = (f) => {
  const t = f.totals;
  return [
    'Amounts are in Rs. A business day runs from 4 AM to 4 AM.',
    f.openDay ? `${dayText(f.openDay)} is still open, so its figures will grow.` : '',
    'Expenses are shown separately and are not taken off sales.',
    t.fees ? `Sales before tax include Rs ${Math.round(t.fees).toLocaleString('en-US')} of delivery charges, which are not part of any item.` : '',
    f.voided ? `${count(f.voided, 'voided order')} left out.` : '',
    t.changes || t.remakes
      ? `${[t.changes && count(t.changes, 'change') + ' to paid orders', t.remakes && count(t.remakes, 'remake')].filter(Boolean).join(' and ')} not counted as orders; the money is in the totals.`
      : '',
  ].filter(Boolean);
};

module.exports = { dayText, shortDay, periodText, madeText, ratesText, orderNo, count, notesOf };
