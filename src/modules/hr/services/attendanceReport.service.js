const AppError = require('../../../shared/errors/AppError');
const AttendanceDay = require('../models/AttendanceDay');
const { listEmployees, getEmployee } = require('./employee.service');
const { personMonth, isOfficeOnly, daysOf, dayOf } = require('../report/monthDays');
const { attendancePdf } = require('../report/attendancePdf');

/*
 * The month's attendance as a PDF (1 Jan 2027): everyone, or one person when `employeeId` is given. Read-only.
 * The people are the ones the Attendance page lists, and anyone switched off since who worked in the month. Accounts
 * that never clock in are left out of the report for everyone, and named in it.
 */
const attendanceReport = async (actor, query = {}) => {
  const month = String(query.month || '');
  const employeeId = query.employeeId && String(query.employeeId);
  const now = Date.now();
  const today = dayOf(now);
  if (!/^20\d\d-(0[1-9]|1[0-2])$/.test(month) || month > today.slice(0, 7)) throw new AppError('Pick a month', 400);
  const one = Boolean(employeeId);
  if (!one && actor.hrRole !== 'admin') throw new AppError('You do not have permission for this', 403);

  const staff = one ? [await getEmployee(actor, employeeId)] : (await listEmployees(actor, { status: 'all', limit: 200 })).items;
  const days = daysOf(month);
  const [from, to] = [days[0], days[days.length - 1]];
  const rows = new Map(staff.map((e) => [String(e._id), []]));
  const found = await AttendanceDay.find({ employee: { $in: staff.map((e) => e._id) }, workDate: { $gte: from, $lte: to } }).lean();
  for (const r of found) rows.get(String(r.employee)).push(r);

  const listed = staff.filter((e) => one || e.status === 'active' || rows.get(String(e._id)).some((r) => r.timeIn || r.timeOut));
  const office = one ? [] : listed.filter((e) => isOfficeOnly(e, rows.get(String(e._id))));
  const people = listed
    .filter((e) => !office.includes(e))
    .map((e) => personMonth(e, rows.get(String(e._id)), month, now));
  const who = one ? `_${String(staff[0].displayName).normalize('NFKD').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || staff[0].employeeNumber}` : '';
  return {
    name: `Fatman_Attendance${who}_${month}.pdf`,
    what: `the attendance report of ${one ? staff[0].displayName : 'all staff'}, ${month} (PDF)`,
    file: await attendancePdf({ month, from, to, today, now, people, one, leftOut: office.map((e) => e.displayName) }),
  };
};

module.exports = { attendanceReport };
