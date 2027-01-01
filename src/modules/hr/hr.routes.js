const express = require('express');
const ctrl = require('./hr.controller');
const { requireHrAuth, requirePerm, everyoneWith, requireSuper } = require('./middleware/hrAuth');
const { watchHr } = require('../activity/record');
const activity = require('../activity/activity.service');
const asyncHandler = require('../../shared/utils/asyncHandler');
const ApiResponse = require('../../shared/utils/ApiResponse');

const router = express.Router();

router.post('/auth/login', ctrl.login);

router.use(requireHrAuth);
router.use(watchHr); // every change made from here on is written down (activity/record.js)

/* Department permissions: who may sign in, and what each person may do (22 Dec 2026).
   The keys below are the ones in access/catalogue.js. */
router.use('/access', require('../access/access.routes'));

// Who changed what, in the tills and in HR (1 Jan 2027)
router.get('/activity', requireSuper, asyncHandler(async (req, res) => ApiResponse.success(res, await activity.list(req.query))));

router.get('/auth/me', ctrl.me);
router.get('/settings', ctrl.getSettings);

router.get('/departments', ctrl.listDepartments);
router.post('/departments', requirePerm('hr.staff.edit'), ctrl.createDepartment);
router.patch('/departments/:id', requirePerm('hr.staff.edit'), ctrl.updateDepartment);

router.get('/shifts', ctrl.listShifts);
router.post('/shifts', requirePerm('hr.shifts.edit'), ctrl.createShift);
router.patch('/shifts/:id', requirePerm('hr.shifts.edit'), ctrl.updateShift);
router.post('/employees/:id/assign-shift', requirePerm('hr.staff.edit'), ctrl.assignShift);

// The pages that show other people need the names; only Staff gets the private details (see the controller).
router.get(
  '/employees',
  requirePerm('hr.staff', 'hr.attendance', 'hr.leave', 'hr.overtime', 'hr.corrections'),
  ctrl.listEmployees
);
router.get('/employees/export.csv', requirePerm('hr.staff.export'), ctrl.exportEmployees);
router.get('/employees/next-number', requirePerm('hr.staff.add'), ctrl.previewEmployeeNumber);
router.get('/employees/:id', everyoneWith('hr.staff', 'hr.attendance'), ctrl.getEmployee);
router.get('/employees/:id/audit', requirePerm('hr.staff'), ctrl.employeeAudit);
router.post('/employees', requirePerm('hr.staff.add'), ctrl.createEmployee);
router.patch('/employees/:id', requirePerm('hr.staff.edit'), ctrl.updateEmployee);
router.post('/employees/:id/activate', requirePerm('hr.staff.status'), ctrl.activateEmployee);
router.post('/employees/:id/deactivate', requirePerm('hr.staff.status'), ctrl.deactivateEmployee);
router.post('/employees/:id/remove', requirePerm('hr.staff.remove'), ctrl.removeEmployee);

// ---- Devices / punches / ZKTeco LAN agent (uFace800 Plus · port 4370) ----
// The calls with no button in HR (add a machine, pull, manual punch, rebuild) stay with the super admin.
router.get('/devices', requirePerm('hr.devices'), ctrl.listDevices);
router.post('/devices', requireSuper, ctrl.createDevice);
router.patch('/devices/:id', requireSuper, ctrl.updateDevice);
router.post('/devices/pull-all', requireSuper, ctrl.pullAllDevices);
router.post('/devices/:id/test', requireSuper, ctrl.testDevice);
router.post('/devices/:id/pull', requireSuper, ctrl.pullDevice);
router.get('/adms/setup', requirePerm('hr.devices'), ctrl.getAdmsSetup);
router.post('/devices/:id/adms-resync', requirePerm('hr.devices.sync'), ctrl.admsResyncDevice);

router.get(
  '/punches',
  requirePerm('hr.logs'),
  (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  },
  ctrl.listPunches
);
router.post('/punches/manual', requireSuper, ctrl.createManualPunch);
router.post('/attendance/run-worker', requireSuper, ctrl.runAttendanceWorker);
router.post('/attendance/rebuild', requireSuper, ctrl.rebuildAttendanceDay);
router.get('/attendance', everyoneWith('hr.attendance', 'hr.home'), ctrl.listAttendance);
// A month as a PDF: everyone, or one person with ?employeeId= (1 Jan 2027)
router.get('/attendance/report.pdf', everyoneWith('hr.attendance'), ctrl.attendanceReport);
router.get('/presence', requirePerm('hr.board', 'hr.home'), ctrl.presenceNow);

router.get('/dashboard', everyoneWith('hr.home'), ctrl.getDashboard);

router.get('/leave/types', ctrl.leaveTypes);
router.get('/leave', everyoneWith('hr.leave'), ctrl.listLeaves);
router.get('/leave/:id', everyoneWith('hr.leave'), ctrl.getLeave);
router.post('/leave', requireOwnOr('hr.leave.apply'), ctrl.submitLeave);
router.post('/leave/:id/decide', requirePerm('hr.leave.decide'), ctrl.decideLeave);

router.get('/balances', everyoneWith('hr.leave'), ctrl.listBalances);
router.patch('/balances/:id', requirePerm('hr.leave.balance'), ctrl.updateBalances);

router.get('/holidays', ctrl.listHolidays);
router.post('/holidays', requirePerm('hr.leave.holidays'), ctrl.upsertHoliday);
router.delete('/holidays/:id', requirePerm('hr.leave.holidays'), ctrl.removeHoliday);

router.get('/corrections', everyoneWith('hr.corrections'), ctrl.listCorrections);
router.post('/corrections', requireOwnOr('hr.corrections.add'), ctrl.createCorrection);
router.post('/corrections/:id/decide', requirePerm('hr.corrections.decide'), ctrl.decideCorrection);

router.get('/overtime', everyoneWith('hr.overtime'), ctrl.listOvertime);
router.post('/overtime', requirePerm('hr.overtime.add'), ctrl.startOvertime);
router.post('/overtime/:id/end', requirePerm('hr.overtime.add'), ctrl.endOvertime);
router.patch('/overtime/:id', requirePerm('hr.overtime.add'), ctrl.updateOvertime);
router.delete('/overtime/:id', requirePerm('hr.overtime.remove'), ctrl.deleteOvertime);

/** Their own leave or correction with "My own timesheet and leave"; for others with the permission named. */
function requireOwnOr(key) {
  return [
    (req, res, next) => {
      if (req.hrUser.can('hr.mine', key)) return next();
      return requirePerm(key)(req, res, next);
    },
    everyoneWith(key),
  ];
}

module.exports = router;
