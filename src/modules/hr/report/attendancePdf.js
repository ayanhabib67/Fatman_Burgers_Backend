const { pdfFile, n0 } = require('../../pos/report/pdfKit');
const { dayText, periodText, madeText } = require('../../pos/report/words');

/* A month of attendance as a PDF, in the words of the HR pages: everyone, or one person. */
const KIND = {
  present: 'Present', late: 'Late', early: 'Left early', half: 'Half day', absent: 'Absent',
  leave: 'Leave', off: 'Day off', holiday: 'Holiday', today: 'Not in yet',
};
const monthText = (month) => new Intl.DateTimeFormat('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${month}-01T12:00:00Z`));
const clock = (hm) => {
  const [h, m] = String(hm).split(':').map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
};
const hours = (minutes) => {
  const m = Math.max(0, Math.round(Number(minutes) || 0));
  return [Math.floor(m / 60) && `${Math.floor(m / 60)}h`, m % 60 && `${m % 60}m`].filter(Boolean).join(' ') || '0h';
};
const tenths = (minutes) => (Math.round((minutes / 60) * 10) / 10).toLocaleString('en-US', { minimumFractionDigits: 1 });
const mins = (m) => (m < 60 ? `${m} min` : hours(m));

const noteFor = (row) =>
  [
    row?.lateMinutes > 0 && `${mins(row.lateMinutes)} late`,
    row?.earlyMinutes > 0 && row.timeIn && row.timeOut && `left ${mins(row.earlyMinutes)} early`,
  ]
    .filter(Boolean)
    .join(', ');

const DAY_COLS = [['Date', 15], ['In', 14], ['Out', 14], ['Hours', 12, 'right'], ['Status', 13], ['Note', 32]];
const dayRow = ({ ymd, kind, row, inside, minutes }) => [
  dayText(ymd),
  row?.timeIn ? clock(row.timeIn) : row?.timeOut ? 'No check-in' : '-',
  inside ? 'Inside' : row?.timeOut ? clock(row.timeOut) : row?.timeIn ? 'No check-out' : '-',
  (row?.timeIn && row?.timeOut) || inside ? hours(minutes) : '-',
  KIND[kind] || '',
  noteFor(row),
];

const nameOf = (emp) => `${emp.displayName || 'No name'}${emp.status === 'inactive' ? ' (not active)' : ''}`;
const about = (emp) =>
  [`#${emp.employeeNumber}`, emp.designation, emp.department?.name, emp.dutyStart && emp.dutyEnd && `Duty ${clock(emp.dutyStart)} to ${clock(emp.dutyEnd)}`]
    .filter(Boolean)
    .join(', ');
const totals = ({ sum }) => [sum.present, sum.late, sum.early, sum.half, sum.absent, sum.leave];

const notes = (r) =>
  [
    'Present counts the late and left-early days too. Hours after midnight belong to the day the duty began.',
    r.today.startsWith(r.month) ? `The month is not over: this is up to ${dayText(r.today)}, and hours of people still inside are counted up to now.` : '',
    r.people.some((p) => p.emp.status === 'inactive') ? 'People marked "not active" worked in this month; days after they left still count as absent.' : '',
    r.leftOut?.length ? `Left out, as they do not clock in: ${r.leftOut.join(', ')}.` : '',
    `Made on ${madeText(r.now)}.`,
  ]
    .filter(Boolean)
    .join(' ');

/** r = { month, from, to, today, now, people: [personMonth], one, leftOut: [names] } */
const attendancePdf = (r) => {
  const period = periodText(r.from, r.today.startsWith(r.month) ? r.today : r.to);
  const title = r.one ? `${nameOf(r.people[0].emp)}: attendance` : 'Fatman Burgers: Attendance';
  return pdfFile(`${r.one ? nameOf(r.people[0].emp) : 'Fatman Burgers'}, Attendance, ${monthText(r.month)}`, 'report', ({ top, cards, heading, table, say }) => {
    const dayTable = (p) =>
      p.days.length ? table(DAY_COLS, p.days.map(dayRow), null, { size: 8.3, h: 15 }) : say('Nothing to show for this month.');
    if (r.one) {
      const [p] = r.people;
      top(title, period, `${about(p.emp)}. ${notes(r)}`);
      cards([...['Present', 'Late', 'Left early', 'Half day', 'Absent', 'Leave'].map((name, i) => [name, String(totals(p)[i])]), ['Hours worked', tenths(p.sum.minutes)]]);
      heading('Day by day');
      dayTable(p);
      return;
    }
    const all = r.people.map((p) => [...totals(p), p.sum.off, p.sum.minutes]);
    const add = (i) => all.reduce((n, t) => n + t[i], 0);
    top(title, period, notes(r));
    cards([['Staff', String(r.people.length)], ['Days present', n0(add(0))], ['Days late', n0(add(1))], ['Days absent', n0(add(4))], ['Days on leave', n0(add(5))], ['Hours worked', tenths(add(7))]]);
    heading('Everyone');
    if (!r.people.length) {
      say('No staff in this month.');
      return;
    }
    table(
      [['Name', 25], ['No.', 9], ['Present', 9, 'right'], ['Late', 7, 'right'], ['Left early', 11, 'right'], ['Half day', 10, 'right'], ['Absent', 9, 'right'], ['Leave', 8, 'right'], ['Day off', 9, 'right'], ['Hours', 10, 'right']],
      r.people.map((p, i) => [nameOf(p.emp), String(p.emp.employeeNumber ?? ''), ...all[i].slice(0, 7).map(n0), tenths(all[i][7])]),
      ['Total', '', ...[0, 1, 2, 3, 4, 5, 6].map((i) => n0(add(i))), tenths(add(7))],
      { size: 8.3, h: 15 }
    );
    for (const p of r.people) {
      const [present, late, early, half, absent, leave] = totals(p);
      /* a person's days stay on one page when they can */
      heading(nameOf(p.emp), `${about(p.emp)}. Present ${present}, late ${late}, left early ${early}, half day ${half}, absent ${absent}, leave ${leave}. ${tenths(p.sum.minutes)} hours worked.`, 80 + p.days.length * 15);
      dayTable(p);
    }
  });
};

module.exports = { attendancePdf };
