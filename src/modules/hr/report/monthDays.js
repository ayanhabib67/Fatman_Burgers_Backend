const { toLocalDateString } = require('../utils/time');

/*
 * One person's month, worked out as the HR pages do it, so the PDF and the screen agree: a port of
 * frontend/src/modules/hr/lib/attendance.js (dayKind, isInsideNow, workedMinutes, summarize). Change both together.
 */
const dayOf = (when) => toLocalDateString(new Date(when));
const weekdayOf = (ymd) => new Date(`${ymd}T12:00:00Z`).getUTCDay();

const isOffDay = (emp, ymd) => {
  const wd = weekdayOf(ymd);
  const roster = (emp.weeklyRoster || []).find((r) => Number(r.weekday) === wd);
  if (roster) return Boolean(roster.off);
  const working = emp.shift?.workingDays;
  return !(Array.isArray(working) && working.length ? working : [1, 2, 3, 4, 5, 6]).includes(wd);
};

/* today's duty is over (day shifts only), so no punch means absent */
const dutyOver = (emp, now) => {
  const start = (emp.dutyStart || '09:00').slice(0, 5);
  const end = (emp.dutyEnd || '17:00').slice(0, 5);
  return end > start && new Date(now + 5 * 3600000).toISOString().slice(11, 16) > end;
};

const startDate = (emp) => emp.joiningDate || (emp.createdAt ? dayOf(emp.createdAt) : null);

const dayKind = (row, emp, ymd, now) => {
  const today = dayOf(now);
  const from = startDate(emp);
  if (from && ymd < from && !(row && (row.timeIn || row.timeOut))) return 'before';
  if (row) {
    const s = row.status;
    if (s === 'Leave' || s === 'Lieu' || s === 'Official-leave') return 'leave';
    if (s === 'Public-holiday') return 'holiday';
    if (s === 'Half-day') return 'half';
    if (s === 'Absent') return 'absent';
    if (s === 'Early-departure') return 'early';
    if (row.timeIn) return row.lateMinutes > 0 || s === 'Late' ? 'late' : 'present';
    if (s === 'Missing Check-In') return 'present';
    if (s === 'Weekend') return 'off';
  }
  if (ymd > today) return 'future';
  if (isOffDay(emp, ymd)) return 'off';
  if (ymd === today) return dutyOver(emp, now) ? 'absent' : 'today';
  return 'absent';
};

/* "inside" older than this is a day the server has not closed yet, not someone still at work */
const INSIDE_FRESH_MS = 18 * 3600000;
const isInside = (row, now) => {
  if (!row?.currentlyInside || !row.timeInAt) return false;
  const since = now - new Date(row.timeInAt).getTime();
  return since >= 0 && since < INSIDE_FRESH_MS;
};
const workedMinutes = (row, now) => {
  if (!row) return 0;
  if (row.workingMinutes) return row.workingMinutes;
  if (isInside(row, now)) return Math.max(0, Math.round((now - new Date(row.timeInAt).getTime()) / 60000));
  return row.grossMinutesInside || 0;
};

const daysOf = (month) => {
  const [y, m] = month.split('-').map(Number);
  return Array.from({ length: new Date(Date.UTC(y, m, 0)).getUTCDate() }, (_, i) => `${month}-${String(i + 1).padStart(2, '0')}`);
};

/** { sum, days }: the totals in the cards of the person's page, and the days its table lists, oldest first. */
const personMonth = (emp, rows, month, now) => {
  const today = dayOf(now);
  const byDate = new Map(rows.map((r) => [r.workDate, r]));
  const sum = { present: 0, late: 0, early: 0, half: 0, absent: 0, leave: 0, off: 0, minutes: 0 };
  const days = [];
  for (const ymd of daysOf(month)) {
    const row = byDate.get(ymd) || null;
    const kind = dayKind(row, emp, ymd, now);
    if (kind === 'present' || kind === 'late' || kind === 'early') sum.present += 1;
    if (kind === 'holiday') sum.off += 1;
    else if (kind !== 'present' && kind in sum) sum[kind] += 1;
    const minutes = workedMinutes(row, now);
    sum.minutes += minutes;
    if (ymd <= today && kind !== 'before' && kind !== 'future') days.push({ ymd, kind, row, inside: isInside(row, now), minutes });
  }
  return { emp, sum, days };
};

/*
 * Office accounts do not clock in, so a month without them is not a month of absence: the super admin, and anyone with no
 * working days set (none chosen, or every day off). One punch or leave in the month and they are staff like the others.
 */
const noWorkingDays = (emp) =>
  (!emp.weeklyRoster?.length && !emp.shift?.workingDays?.length) ||
  [0, 1, 2, 3, 4, 5, 6].every((wd) => isOffDay(emp, `2026-02-0${wd + 1}`)); // 1 Feb 2026 is a Sunday
const AWAY = ['Leave', 'Lieu', 'Official-leave'];
const isOfficeOnly = (emp, rows) =>
  (emp.hrRole === 'admin' || noWorkingDays(emp)) && !rows.some((r) => r.timeIn || r.timeOut || AWAY.includes(r.status));

module.exports = { personMonth, isOfficeOnly, daysOf, dayOf };
