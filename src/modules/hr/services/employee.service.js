const Employee = require('../models/Employee');
const Department = require('../models/Department');
const Shift = require('../models/Shift');
const AppError = require('../../../shared/errors/AppError');
const { nextEmployeeNumber, getSettings } = require('./settings.service');
const { writeAudit, listAudit } = require('./audit.service');
const { diff } = require('../../activity/tillWords');
const {
  toLocalDateString,
  isOnProbation,
  probationEndDate,
} = require('../utils/time');

const DUPLICATE_LABELS = {
  employeeNumber: 'This Employee ID',
  zkUserPin: 'This machine ID',
  workEmail: 'This email',
};

const duplicateError = (err) => {
  const field = Object.keys(err.keyPattern || {})[0] || 'field';
  return new AppError(`${DUPLICATE_LABELS[field] || field} is already used by someone else`, 409);
};

/** One name box or first/middle/last: either way we keep a display name and a first name. */
const splitName = (payload) => {
  const displayName =
    String(payload.displayName || '').trim() ||
    [payload.firstName, payload.middleName, payload.lastName]
      .map((p) => String(p || '').trim())
      .filter(Boolean)
      .join(' ');
  const parts = displayName.split(/\s+/).filter(Boolean);
  const firstName = String(payload.firstName || '').trim() || parts[0] || '';
  const lastName = String(payload.firstName || '').trim()
    ? String(payload.lastName || '').trim()
    : parts.slice(1).join(' ');
  return { displayName, firstName, lastName };
};

const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const publicEmployee = (doc, settings) => {
  if (!doc) return null;
  const obj = doc.toObject ? doc.toObject() : { ...doc };
  delete obj.portalPasswordHash;
  delete obj.attendancePrivileges;
  delete obj.access;
  const today = toLocalDateString(new Date(), settings?.timezone || 'Asia/Karachi');
  obj.onProbation = isOnProbation(obj, today);
  obj.probationEndsOn = obj.probationEndedOn || (obj.joiningDate ? probationEndDate(obj.joiningDate) : null);
  return obj;
};

const assertAdmin = (actor) => {
  if (actor?.hrRole !== 'admin') {
    throw new AppError('Admin required', 403);
  }
};

/* A sign-in (email, password, permissions) is given on the Department permissions page only, never here:
   someone who may edit staff must not be able to hand out rights, or take the super admin's away. */
const assertNotSuperAdmin = (employee) => {
  if (employee.hrRole === 'admin') throw new AppError('The super admin cannot be switched off or removed', 400);
};

const scopeDepartmentFilter = (actor, requestedDepartmentId) => {
  if (actor?.hrRole === 'admin') {
    return requestedDepartmentId || null;
  }
  throw new AppError('Directory access denied', 403);
};

const buildListFilter = ({
  actor,
  q,
  departmentId,
  status = 'active',
  hiredFrom,
  portalAccess,
}) => {
  const filter = { deletedAt: null };
  const scopedDept = scopeDepartmentFilter(actor, departmentId);
  if (scopedDept) filter.department = scopedDept;

  if (status === 'active' || status === 'inactive') filter.status = status;
  // status === 'all' → no status filter

  if (q) {
    const rx = new RegExp(escapeRegex(q.trim()), 'i');
    filter.$or = [
      { displayName: rx },
      { firstName: rx },
      { lastName: rx },
      { workEmail: rx },
      { employeeNumber: rx },
    ];
  }

  if (hiredFrom) {
    filter.joiningDate = { $gte: hiredFrom };
  }

  if (portalAccess === 'logged_in') {
    filter.lastPortalLoginAt = { $ne: null };
  } else if (portalAccess === 'never') {
    filter.lastPortalLoginAt = null;
  }

  return filter;
};

const listEmployees = async (actor, query = {}) => {
  const settings = await getSettings();
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(200, Math.max(1, Number(query.limit) || 50));
  const filter = buildListFilter({
    actor,
    q: query.q,
    departmentId: query.departmentId,
    status: query.status || 'active',
    hiredFrom: query.hiredFrom,
    portalAccess: query.portalAccess,
  });

  const [total, rows] = await Promise.all([
    Employee.countDocuments(filter),
    Employee.find(filter)
      .populate('department')
      .populate('shift')
      .sort({ displayName: 1 })
      .skip((page - 1) * limit)
      .limit(limit),
  ]);

  return {
    items: rows.map((r) => publicEmployee(r, settings)),
    page,
    limit,
    total,
    pages: Math.ceil(total / limit) || 1,
  };
};

const getEmployee = async (actor, id) => {
  const settings = await getSettings();
  const row = await Employee.findOne({ _id: id, deletedAt: null })
    .populate('department')
    .populate('shift');
  if (!row) throw new AppError('Employee not found', 404);

  if (actor.hrRole !== 'admin' && String(actor._id) !== String(id)) {
    throw new AppError('Forbidden', 403);
  }

  return publicEmployee(row, settings);
};

const createEmployee = async (actor, payload) => {
  assertAdmin(actor);
  const settings = await getSettings();

  // Only a name is needed. Everything else is optional.
  const { displayName, firstName, lastName } = splitName(payload);
  if (!displayName) throw new AppError('Enter a name', 400);

  let dept = null;
  if (payload.departmentId) {
    dept = await Department.findById(payload.departmentId);
    if (!dept || !dept.active) throw new AppError('Active department required', 400);
  }

  let shift = null;
  if (payload.shiftId) {
    shift = await Shift.findById(payload.shiftId);
    if (!shift || !shift.active) throw new AppError('Active shift required', 400);
  }

  const employeeNumber =
    String(payload.employeeNumber || '').trim() || (await nextEmployeeNumber());

  if (await Employee.exists({ employeeNumber, deletedAt: null })) {
    throw new AppError('This Employee ID is already used by someone else', 409);
  }

  // No machine ID given: use the Employee ID, as the gate machine usually does.
  const pinGiven = String(payload.zkUserPin || '').trim();
  const zkUserPin = pinGiven || employeeNumber;
  if (await Employee.exists({ zkUserPin, deletedAt: null })) {
    throw new AppError(
      pinGiven
        ? 'This machine ID is already used by someone else'
        : `Machine ID ${zkUserPin} (same as the Employee ID) is already used by someone else. Type a different machine ID.`,
      409
    );
  }
  const joiningDate = payload.joiningDate || null;
  const today = toLocalDateString(new Date(), settings.timezone);

  const dutyStart = payload.dutyStart || shift?.dutyStart || '09:00';
  const dutyEnd = payload.dutyEnd || shift?.dutyEnd || '17:00';
  const entitlement =
    payload.leaveEntitlement != null
      ? Number(payload.leaveEntitlement)
      : settings.defaultLeaveEntitlement;
  let remaining =
    payload.leaveRemaining != null ? Number(payload.leaveRemaining) : entitlement;
  if (remaining > entitlement) {
    throw new AppError('Remaining leave cannot exceed entitlement', 400);
  }

  try {
    const employee = await Employee.create({
      employeeNumber,
      firstName,
      middleName: String(payload.firstName || '').trim()
        ? String(payload.middleName || '').trim()
        : '',
      lastName,
      displayName,
      designation: String(payload.designation || '').trim(),
      department: dept?._id || null,
      hrRole: 'employee',
      allDepartments: false,
      phone: String(payload.phone || '').trim(),
      gender: String(payload.gender || '').trim(),
      cnic: String(payload.cnic || '').trim(),
      photoUrl: String(payload.photoUrl || '').trim(),
      joiningDate,
      dateOfBirth: payload.dateOfBirth || null,
      status: payload.status === 'inactive' ? 'inactive' : 'active',
      zkUserPin,
      shift: shift?._id || null,
      dutyStart,
      dutyEnd,
      dutyHistory: [
        {
          fromDate: joiningDate || today,
          toDate: null,
          start: dutyStart,
          end: dutyEnd,
          shift: shift?._id || null,
        },
      ],
      weeklyRoster: Array.isArray(payload.weeklyRoster) ? payload.weeklyRoster : [],
      attendancePrivileges: [],
      leaveEntitlement: entitlement,
      leaveRemaining: remaining,
      probationEndedOn: payload.probationEndedOn || null,
    });

    await writeAudit({
      employeeId: employee._id,
      actor,
      action: 'create',
      summary: `Created ${displayName} (${employeeNumber})`,
    });

    /* Punches the machine already sent under this machine ID now belong to this person:
       ADMS uploads the machine's history, often before HR has added everyone. */
    try {
      const remapped = await require('./punch.service').remapUnmappedForPin(zkUserPin, employee._id);
      if (remapped) {
        await require('./attendanceEngine').processPendingPunches({ limit: Math.max(100, remapped * 2) });
      }
    } catch (remapErr) {
      console.error('[hr] linking earlier punches failed', remapErr.message);
    }

    return publicEmployee(
      await employee.populate(['department', 'shift']),
      settings
    );
  } catch (err) {
    if (err.code === 11000) throw duplicateError(err);
    throw err;
  }
};

/* what the Activity page shows of a changed person, before and after (1 Jan 2027) */
const DETAILS = [
  ['Name', 'displayName'], ['Job', 'designation'], ['Department', 'department'], ['Phone', 'phone'], ['Gender', 'gender'],
  ['CNIC', 'cnic'], ['Date of birth', 'dateOfBirth'], ['Joined', 'joiningDate'], ['Probation ended', 'probationEndedOn'],
  ['Machine ID', 'zkUserPin'], ['Duty', 'duty'], ['Weekly roster', 'roster'], ['Leave in a year', 'leaveEntitlement'],
  ['Leave left', 'leaveRemaining'], ['Photo', 'photoUrl'],
].map(([label, key]) => [label, (d) => d[key], key === 'photoUrl' || key === 'roster' ? () => 'changed' : undefined]);
const detailsOf = async (employee) => {
  const e = employee.toObject({ depopulate: true });
  return {
    ...e,
    department: e.department ? (await Department.findById(e.department).select('name').lean())?.name : '',
    duty: `${e.dutyStart} to ${e.dutyEnd}`,
    roster: JSON.stringify((e.weeklyRoster || []).map(({ _id, ...day }) => day)),
  };
};

const updateEmployee = async (actor, id, payload) => {
  assertAdmin(actor);
  const settings = await getSettings();
  const employee = await Employee.findOne({ _id: id, deletedAt: null });
  if (!employee) throw new AppError('Employee not found', 404);

  const today = toLocalDateString(new Date(), settings.timezone);
  const changes = [];
  const before = await detailsOf(employee);

  const setStr = (field, value) => {
    if (value === undefined) return;
    const next = value == null ? value : String(value).trim();
    if (String(employee[field] || '') !== String(next || '')) {
      changes.push(`${field}`);
      employee[field] = next;
    }
  };

  const namesSent = ['displayName', 'firstName', 'middleName', 'lastName'].some(
    (k) => payload[k] !== undefined
  );
  if (namesSent) {
    const names = splitName({
      displayName: payload.displayName,
      firstName: payload.firstName,
      middleName: payload.middleName,
      lastName: payload.lastName,
    });
    if (!names.displayName) throw new AppError('Enter a name', 400);
    setStr('displayName', names.displayName);
    setStr('firstName', names.firstName);
    setStr('lastName', names.lastName);
    setStr(
      'middleName',
      String(payload.firstName || '').trim() ? payload.middleName || '' : ''
    );
  }
  setStr('designation', payload.designation);
  setStr('phone', payload.phone);
  setStr('gender', payload.gender);
  setStr('cnic', payload.cnic);
  setStr('photoUrl', payload.photoUrl);
  setStr('dateOfBirth', payload.dateOfBirth);
  const prevZk = employee.zkUserPin;
  if (payload.zkUserPin !== undefined) {
    // Cleared machine ID falls back to the Employee ID
    setStr('zkUserPin', String(payload.zkUserPin || '').trim() || employee.employeeNumber);
  }
  if (payload.joiningDate !== undefined) {
    const next = payload.joiningDate || null;
    if ((employee.joiningDate || null) !== next) {
      employee.joiningDate = next;
      changes.push('joiningDate');
    }
  }
  setStr('probationEndedOn', payload.probationEndedOn);

  employee.allDepartments = false;
  if (payload.departmentId !== undefined) {
    if (!payload.departmentId) {
      if (employee.department) {
        employee.department = null;
        changes.push('department');
      }
    } else {
      const dept = await Department.findById(payload.departmentId);
      if (!dept) throw new AppError('Department not found', 404);
      if (String(employee.department || '') !== String(dept._id)) {
        employee.department = dept._id;
        changes.push('department');
      }
    }
  }

  // Attendance privileges removed — always empty
  if ((employee.attendancePrivileges || []).length) {
    employee.attendancePrivileges = [];
    changes.push('privileges_cleared');
  }
  if (payload.weeklyRoster) {
    employee.weeklyRoster = payload.weeklyRoster;
    changes.push('weeklyRoster');
  }

  if (payload.leaveEntitlement != null) {
    employee.leaveEntitlement = Number(payload.leaveEntitlement);
    changes.push('leaveEntitlement');
  }
  if (payload.leaveRemaining != null) {
    employee.leaveRemaining = Number(payload.leaveRemaining);
    changes.push('leaveRemaining');
  }
  if (employee.leaveRemaining > employee.leaveEntitlement) {
    throw new AppError('Remaining leave cannot exceed entitlement', 400);
  }

  // Duty change → history window (do not rewrite past)
  const nextStart = payload.dutyStart;
  const nextEnd = payload.dutyEnd;
  const nextShiftId = payload.shiftId;
  const dutyChanging =
    (nextStart && nextStart !== employee.dutyStart) ||
    (nextEnd && nextEnd !== employee.dutyEnd) ||
    (nextShiftId && String(nextShiftId) !== String(employee.shift || ''));

  if (dutyChanging) {
    let shift = null;
    if (nextShiftId) {
      shift = await Shift.findById(nextShiftId);
      if (!shift || !shift.active) throw new AppError('Active shift required', 400);
      employee.shift = shift._id;
    }
    const start = nextStart || shift?.dutyStart || employee.dutyStart;
    const end = nextEnd || shift?.dutyEnd || employee.dutyEnd;

    if (employee.dutyHistory?.length) {
      const last = employee.dutyHistory[employee.dutyHistory.length - 1];
      if (!last.toDate) last.toDate = today;
    }
    employee.dutyHistory.push({
      fromDate: today,
      toDate: null,
      start,
      end,
      shift: employee.shift,
    });
    employee.dutyStart = start;
    employee.dutyEnd = end;
    changes.push('duty');
  }

  try {
    await employee.save();
  } catch (err) {
    if (err.code === 11000) throw duplicateError(err);
    throw err;
  }

  if (String(employee.zkUserPin) !== String(prevZk)) {
    const remapped = await require('./punch.service').remapUnmappedForPin(
      employee.zkUserPin,
      employee._id
    );
    if (remapped) {
      await require('./attendanceEngine').processPendingPunches({ limit: 100 });
    }
  }

  await writeAudit({
    employeeId: employee._id,
    actor,
    action: 'edit',
    summary: `Updated ${employee.displayName}: ${changes.join(', ') || 'no field changes'}`,
    meta: { changes, details: diff(before, await detailsOf(employee), DETAILS) },
  });

  return publicEmployee(await employee.populate(['department', 'shift']), settings);
};

const setStatus = async (actor, id, status) => {
  assertAdmin(actor);
  if (!['active', 'inactive'].includes(status)) {
    throw new AppError('Invalid status', 400);
  }
  const settings = await getSettings();
  const employee = await Employee.findOne({ _id: id, deletedAt: null });
  if (!employee) throw new AppError('Employee not found', 404);
  if (status !== 'active') assertNotSuperAdmin(employee);

  employee.status = status;
  await employee.save();
  await writeAudit({
    employeeId: employee._id,
    actor,
    action: status === 'active' ? 'activate' : 'deactivate',
    summary: `${status === 'active' ? 'Activated' : 'Deactivated'} ${employee.displayName}`,
  });
  return publicEmployee(await employee.populate(['department', 'shift']), settings);
};

const softRemove = async (actor, id) => {
  assertAdmin(actor);
  const employee = await Employee.findOne({ _id: id, deletedAt: null });
  if (!employee) throw new AppError('Employee not found', 404);
  assertNotSuperAdmin(employee);

  employee.deletedAt = new Date();
  employee.status = 'inactive';
  // Free unique keys for reuse while keeping history on this document
  employee.workEmail = employee.workEmail
    ? `deleted.${Date.now()}.${employee.workEmail}`
    : null;
  employee.zkUserPin = `deleted.${Date.now()}.${employee.zkUserPin}`;
  employee.employeeNumber = `deleted.${Date.now()}.${employee.employeeNumber}`;
  await employee.save();

  await writeAudit({
    employeeId: employee._id,
    actor,
    action: 'remove',
    summary: `Soft-removed ${employee.displayName}`,
  });

  return { ok: true };
};

const exportCsv = async (actor, query = {}) => {
  const result = await listEmployees(actor, { ...query, page: 1, limit: 5000 });
  const header = [
    'employeeNumber',
    'displayName',
    'designation',
    'department',
    'workEmail',
    'status',
    'zkUserPin',
    'joiningDate',
    'hrRole',
  ];
  const lines = [header.join(',')];
  for (const row of result.items) {
    const vals = [
      row.employeeNumber,
      row.displayName,
      row.designation,
      row.department?.name || '',
      row.workEmail || '',
      row.status,
      row.zkUserPin,
      row.joiningDate,
      row.hrRole,
    ].map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`);
    lines.push(vals.join(','));
  }
  return lines.join('\n');
};

module.exports = {
  splitName,
  listEmployees,
  getEmployee,
  createEmployee,
  updateEmployee,
  setStatus,
  softRemove,
  exportCsv,
  listAudit,
  publicEmployee,
};
