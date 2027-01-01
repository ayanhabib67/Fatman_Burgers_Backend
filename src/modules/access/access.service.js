const bcrypt = require('bcryptjs');
const Employee = require('../hr/models/Employee');
const Device = require('../pos/models/Device');
const AppError = require('../../shared/errors/AppError');
const { writeAudit } = require('../hr/services/audit.service');
const { splitName } = require('../hr/services/employee.service');
const { getSetting, setSetting } = require('../pos/services/settings.service');
const { DEPARTMENTS, ROLES, cleanPerms, hasDepartment } = require('./catalogue');

/*
 * Who may sign in, and what each person may do (22 Dec 2026).
 *
 * An account is a person on the staff list (hremployees): their email, password and `access`. The super
 * admin is an HR admin account; it always has everything, and nothing here can change or switch it off.
 * Rights are read from the database on every request, so a switch turned off on the permissions page
 * works at once on every device. `access.ver` goes up when a password changes or a person is switched
 * off: every sign-in made before that ends.
 */
const OUTLET = 'fatman';
const SELECT = 'displayName firstName workEmail photoUrl designation employeeNumber hrRole status deletedAt access lastPortalLoginAt';
const PASSWORD_MIN = 6;

const isSuper = (employee) => employee?.hrRole === 'admin';
const nameOf = (employee) => String(employee?.displayName || employee?.firstName || 'Staff').trim();

/** What this person may do now, or null when they may not sign in at all. */
const rightsOf = (employee) => {
  if (!employee || employee.deletedAt || employee.status !== 'active') return null;
  const sup = isSuper(employee);
  const access = employee.access;
  if (!sup && !access?.on) return null;
  const list = sup ? [] : cleanPerms(access.perms);
  const set = new Set(list);
  return {
    id: String(employee._id),
    name: nameOf(employee),
    email: employee.workEmail || '',
    role: sup ? 'Super admin' : access.role || '',
    super: sup,
    ver: Number(access?.ver) || 0,
    perms: list,
    waiterId: String(access?.waiterId || ''),
    can: (...keys) => sup || keys.some((k) => set.has(k)),
    has: (department) => sup || hasDepartment(set, department),
  };
};

const rightsById = async (id) => rightsOf(await Employee.findById(id).select(SELECT).lean());

/* ---------- signing in ---------- */
const TRIES = 5;
const LOCK_MS = 2 * 60000;
const fails = new Map(); // email -> { count, until }

/** One check for the till and for HR: five wrong tries on an email lock it for two minutes. */
const checkPassword = async ({ email, password } = {}) => {
  const mail = String(email || '').trim().toLowerCase().slice(0, 200);
  const pass = String(password || '').slice(0, 200);
  if (!mail || !pass) return { error: 'bad_login' };
  const now = Date.now();
  const fail = fails.get(mail);
  if (fail && fail.until > now) return { error: 'locked', wait: Math.ceil((fail.until - now) / 1000) };

  const employee = await Employee.findOne({ workEmail: mail, deletedAt: null }).select(`${SELECT} +portalPasswordHash`);
  const ok = Boolean(employee?.portalPasswordHash) && (await bcrypt.compare(pass, employee.portalPasswordHash));
  if (!ok) {
    const count = (fail && !fail.until ? fail.count : 0) + 1;
    const until = count >= TRIES ? now + LOCK_MS : 0;
    if (fails.size > 5000) fails.clear();
    fails.set(mail, { count, until });
    return until ? { error: 'locked', wait: Math.ceil(LOCK_MS / 1000) } : { error: 'bad_login' };
  }
  fails.delete(mail);
  const rights = rightsOf(employee);
  if (!rights) return { error: 'switched_off' };
  await Employee.updateOne({ _id: employee._id }, { $set: { lastPortalLoginAt: new Date() } });
  return { employee, rights };
};

/* ---------- the Counter and Waiter PINs ---------- */
const pinKey = (outlet) => `access:${outlet}`;
const pinsOn = async (outlet = OUTLET) => (await getSetting(pinKey(outlet)))?.pinsOff !== true;

/* ---------- the permissions page (super admin only) ---------- */
const cleanEmail = (v) => {
  const mail = String(v || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail) || mail.length > 120) throw new AppError('Enter a proper email, like ayan@fatman.com', 400);
  return mail;
};
const cleanPassword = (v) => {
  const pass = String(v || '');
  if (pass.length < PASSWORD_MIN) throw new AppError(`The password needs at least ${PASSWORD_MIN} characters`, 400);
  if (pass.length > 100) throw new AppError('That password is too long', 400);
  return pass;
};
const cleanRole = (v) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, 30) || 'Custom';

const waiterList = () => require('../pos/services/waiters.service').peopleWaiters(OUTLET);

/**
 * A waiter's orders carry a name from the till's waiter list. Picks that person's entry (the one chosen
 * on the page, else the same name) and adds one when there is none.
 */
const waiterFor = async (wanted, name) => {
  const list = await waiterList();
  const byId = list.find((w) => w.id === String(wanted || ''));
  if (byId) return byId.id;
  const same = list.find((w) => w.name.trim().toLowerCase() === name.toLowerCase());
  if (same) return same.id;
  const { applyChanges } = require('../pos/services/apply.service');
  const { withOutletLock } = require('../../shared/utils/outletLock');
  const id = Date.now();
  await withOutletLock(OUTLET, () =>
    applyChanges({
      changes: { people: [{ id, role: 'waiter', name: name.slice(0, 40), u: id }] },
      label: 'Department permissions',
      role: 'owner',
      outlet: OUTLET,
    })
  );
  return String(id);
};

const personRow = (e) => ({
  id: String(e._id),
  name: nameOf(e),
  email: e.workEmail || '',
  photoUrl: e.photoUrl || '',
  designation: e.designation || '',
  number: e.employeeNumber || '',
  working: e.status === 'active',
  lastSignIn: e.lastPortalLoginAt || null,
  role: isSuper(e) ? 'Super admin' : e.access?.role || '',
  on: isSuper(e) || Boolean(e.access?.on),
  perms: isSuper(e) ? [] : cleanPerms(e.access?.perms),
  waiterId: String(e.access?.waiterId || ''),
});

const overview = async (actor) => {
  const [rows, waiters, pins] = await Promise.all([
    Employee.find({ deletedAt: null }).select(SELECT).sort({ displayName: 1 }).lean(),
    waiterList(),
    pinsOn(),
  ]);
  const admins = rows.filter(isSuper);
  const people = rows.filter((e) => !isSuper(e) && e.access);
  const rest = rows.filter((e) => !isSuper(e) && !e.access && e.status === 'active' && e.hrRole !== 'pos');
  return {
    departments: DEPARTMENTS,
    roles: ROLES,
    people: people.map(personRow),
    admins: admins.map((e) => ({ ...personRow(e), me: String(e._id) === String(actor._id) })),
    staff: rest.map((e) => ({ id: String(e._id), name: nameOf(e), photoUrl: e.photoUrl || '', designation: e.designation || '', number: e.employeeNumber || '', email: e.workEmail || '' })),
    waiters,
    pinsOn: pins,
  };
};

const findPerson = async (id) => {
  const employee = await Employee.findOne({ _id: id, deletedAt: null }).select(`${SELECT} +portalPasswordHash`);
  if (!employee) throw new AppError('That person is not on the staff list', 404);
  if (isSuper(employee)) throw new AppError('The super admin always has everything', 400);
  return employee;
};

const saveEmployee = async (employee) => {
  try {
    await employee.save();
  } catch (err) {
    if (err?.code === 11000) throw new AppError('This email is already used by someone else', 409);
    throw err;
  }
};

const endSignIns = (id) => Device.updateMany({ account: String(id), revoked: false }, { $set: { revoked: true } });

const summaryOf = (perms) => {
  const parts = DEPARTMENTS.map((d) => {
    const pages = d.pages.filter((p) => perms.includes(`${d.key}.${p.key}`));
    return pages.length ? `${d.name} (${pages.map((p) => p.name).join(', ')})` : '';
  }).filter(Boolean);
  return parts.join('; ') || 'nothing';
};

const setPerms = async (employee, { role, perms, waiterId }) => {
  const list = cleanPerms(perms);
  if (!list.length) throw new AppError('Switch on at least one page', 400);
  const was = employee.access || {};
  employee.access = {
    on: was.on !== false,
    role: cleanRole(role),
    perms: list,
    ver: Number(was.ver) || 0,
    waiterId: hasDepartment(list, 'waiter') ? await waiterFor(waiterId || was.waiterId, nameOf(employee)) : String(was.waiterId || ''),
    since: was.since || new Date(),
  };
  return list;
};

const grant = async (actor, body = {}) => {
  const employee = await findPerson(body.employeeId);
  if (employee.access) throw new AppError(`${nameOf(employee)} already has access. Open Edit instead.`, 409);
  if (employee.status !== 'active') throw new AppError(`${nameOf(employee)} is not active in HR`, 400);
  employee.workEmail = cleanEmail(body.email);
  employee.portalPasswordHash = await bcrypt.hash(cleanPassword(body.password), 10);
  const list = await setPerms(employee, body);
  await saveEmployee(employee);
  await writeAudit({ employeeId: employee._id, actor, action: 'access', summary: `Gave sign-in as ${employee.access.role}: ${summaryOf(list)}` });
  return personRow(employee);
};

/** The name on the staff list, so it changes everywhere. Says whether it is a new one. */
const rename = (employee, value) => {
  const names = splitName({ displayName: String(value || '').replace(/\s+/g, ' ') });
  if (!names.displayName) throw new AppError('Enter a name', 400);
  if (names.displayName === nameOf(employee)) return false;
  Object.assign(employee, names, { middleName: '' });
  return true;
};

const edit = async (actor, id, body = {}) => {
  const employee = await findPerson(id);
  if (!employee.access) throw new AppError('This person has no access yet', 404);
  const now = () => JSON.stringify([employee.workEmail, employee.access.role, [...cleanPerms(employee.access.perms)].sort(), employee.access.waiterId]);
  const before = now();
  const oldName = nameOf(employee);
  const renamed = body.name !== undefined && rename(employee, body.name);
  if (body.email !== undefined) employee.workEmail = cleanEmail(body.email);
  const list = await setPerms(employee, body);
  await saveEmployee(employee);
  // written down as the same change made in Staff is
  if (renamed) {
    const name = nameOf(employee);
    await writeAudit({ employeeId: employee._id, actor, action: 'edit', summary: `Updated ${name}: displayName`, meta: { changes: ['displayName'], details: [{ k: 'Name', from: oldName, to: name }] } });
  }
  if (!renamed || before !== now()) {
    await writeAudit({ employeeId: employee._id, actor, action: 'access', summary: `Changed permissions (${employee.access.role}): ${summaryOf(list)}` });
  }
  return personRow(employee);
};

const setPassword = async (actor, id, body = {}) => {
  const employee = await findPerson(id);
  if (!employee.access) throw new AppError('This person has no access yet', 404);
  employee.portalPasswordHash = await bcrypt.hash(cleanPassword(body.password), 10);
  employee.access.ver = (Number(employee.access.ver) || 0) + 1;
  await saveEmployee(employee);
  await endSignIns(employee._id);
  fails.delete(employee.workEmail);
  await writeAudit({ employeeId: employee._id, actor, action: 'access', summary: 'Changed the sign-in password' });
  return personRow(employee);
};

const setOn = async (actor, id, on) => {
  const employee = await findPerson(id);
  if (!employee.access) throw new AppError('This person has no access yet', 404);
  if (on && employee.status !== 'active') throw new AppError(`${nameOf(employee)} is not active in HR`, 400);
  employee.access.on = on;
  if (!on) employee.access.ver = (Number(employee.access.ver) || 0) + 1;
  await saveEmployee(employee);
  if (!on) await endSignIns(employee._id);
  await writeAudit({ employeeId: employee._id, actor, action: 'access', summary: on ? 'Switched sign-in on' : 'Switched sign-in off' });
  return personRow(employee);
};

/** The super admin's own password: asks for the current one, and signs every other device out. */
const setOwnPassword = async (actor, { current, password } = {}) => {
  const employee = await Employee.findOne({ _id: actor._id, deletedAt: null }).select(`${SELECT} +portalPasswordHash`);
  if (!employee || !(await bcrypt.compare(String(current || ''), employee.portalPasswordHash || ''))) {
    throw new AppError('Your current password is not right', 400);
  }
  employee.portalPasswordHash = await bcrypt.hash(cleanPassword(password), 10);
  if (!employee.access) employee.access = { on: true, role: 'Super admin', perms: [], ver: 0, waiterId: '' };
  employee.access.ver = (Number(employee.access.ver) || 0) + 1;
  await saveEmployee(employee);
  await endSignIns(employee._id);
  await writeAudit({ employeeId: employee._id, actor, action: 'access', summary: 'Changed own sign-in password' });
  return { token: require('../hr/services/auth.service').signToken(employee._id, employee.access.ver) };
};

const setPins = async (actor, on) => {
  if (!on) {
    const rows = await Employee.find({ deletedAt: null, status: 'active', 'access.on': true }).select(SELECT).lean();
    if (!rows.some((e) => !isSuper(e) && rightsOf(e)?.can('counter.sell', 'counter.orders'))) {
      throw new AppError('Give someone the Counter first, or nobody could open the till', 400);
    }
  }
  await setSetting(pinKey(OUTLET), { pinsOff: !on, by: nameOf(actor), at: Date.now() });
  await require('../activity/record').save({ account: String(actor._id), name: nameOf(actor), area: 'access', text: `Switched the Counter and Waiter PINs ${on ? 'on' : 'off'}`, bad: !on });
  return { pinsOn: on };
};

module.exports = {
  isSuper,
  rightsOf,
  rightsById,
  checkPassword,
  pinsOn,
  overview,
  grant,
  edit,
  setPassword,
  setOn,
  setOwnPassword,
  setPins,
};
