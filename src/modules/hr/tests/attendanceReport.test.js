const assert = require('assert');
const { personMonth, isOfficeOnly } = require('../report/monthDays');
const { attendancePdf } = require('../report/attendancePdf');

/* The month report: days and totals as the person's HR page shows them. No database. */
const emp = { displayName: 'Ali', employeeNumber: '7', status: 'active', dutyStart: '16:00', dutyEnd: '02:00', joiningDate: '2026-12-03', weeklyRoster: [{ weekday: 1, off: true }], shift: { workingDays: [0, 1, 2, 3, 4, 5, 6] } };
const now = Date.parse('2026-12-10T14:00:00Z'); // 7 PM in Karachi
const row = (day, status, more) => ({ workDate: `2026-12-${day}`, status, ...more });
const rows = [
  row('03', 'Present', { timeIn: '16:00', timeOut: '02:00', workingMinutes: 600 }),
  row('04', 'Late', { timeIn: '16:40', timeOut: '02:00', lateMinutes: 40, workingMinutes: 560 }),
  row('05', 'Early-departure', { timeIn: '16:00', timeOut: '23:00', earlyMinutes: 180, workingMinutes: 420 }),
  row('06', 'Half-day', { timeIn: '21:00', timeOut: '02:00', workingMinutes: 300 }),
  row('08', 'Leave'),
  /* never closed by the server: not someone still inside */
  row('09', 'Missing Check-Out', { timeIn: '16:00', timeInAt: new Date('2026-12-09T11:00:00Z'), currentlyInside: true }),
  row('10', 'Present', { timeIn: '16:30', timeInAt: new Date('2026-12-10T11:30:00Z'), currentlyInside: true }),
];

(async () => {
  const p = personMonth(emp, rows, '2026-12', now);
  assert.deepStrictEqual(p.sum, { present: 5, late: 1, early: 1, half: 1, absent: 0, leave: 1, off: 1, minutes: 2030 });
  assert.deepStrictEqual(p.days.map((d) => d.kind), ['present', 'late', 'early', 'half', 'off', 'leave', 'present', 'present']);
  assert.deepStrictEqual(p.days.map((d) => d.inside), [false, false, false, false, false, false, false, true]);
  assert.strictEqual(personMonth(emp, [], '2026-12', now).sum.absent, 6, 'today of a night duty is not absent yet');

  const punch = [row('05', 'Present', { timeIn: '16:00' })];
  const allOff = { weeklyRoster: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, off: true })), shift: emp.shift };
  const absent = [row('05', 'Absent')];
  assert.ok([{ ...emp, hrRole: 'admin' }, {}, { weeklyRoster: [], shift: null }, allOff].every((e) => isOfficeOnly(e, absent)));
  assert.ok([{ ...emp, hrRole: 'admin' }, {}, allOff].every((e) => !isOfficeOnly(e, punch) && !isOfficeOnly(e, [row('08', 'Leave')])));
  assert.ok(!isOfficeOnly(emp, absent) && !isOfficeOnly({ shift: emp.shift }, []), 'staff who were absent stay in');

  const r = { month: '2026-12', from: '2026-12-01', to: '2026-12-31', today: '2026-12-10', now };
  for (const people of [[], [p], Array(30).fill(p)])
    assert.strictEqual((await attendancePdf({ ...r, people })).subarray(0, 5).toString(), '%PDF-');
  assert.strictEqual((await attendancePdf({ ...r, people: [p], one: true })).subarray(0, 5).toString(), '%PDF-');
  console.log('attendance report: all checks passed');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
