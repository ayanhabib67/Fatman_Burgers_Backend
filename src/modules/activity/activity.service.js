const Activity = require('./Activity');
const Employee = require('../hr/models/Employee');
const EmployeeAudit = require('../hr/models/EmployeeAudit');
const LeaveAudit = require('../hr/models/LeaveAudit');
const Journal = require('../pos/models/Journal');
const Record = require('../pos/models/Record');
const AppError = require('../../shared/errors/AppError');
const { describe } = require('./tillWords');

/*
 * Who changed what, for the super admin (1 Jan 2027). Four logs, newest first, read side by side:
 *   j  PosJournal      every record a till ever wrote
 *   a  Activity        deals, PINs, sign-ins, HR pages without a history
 *   e  HrEmployeeAudit staff list and permissions
 *   l  HrLeaveAudit    leave
 * A page's cursor remembers how far each of them has been read, so nothing is skipped or shown twice.
 */
const OUTLET = 'fatman';
const PAGE = 40;
const TZ = '+05:00';
const DAY_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const ID_RE = /^[0-9a-f]{24}$/;

const AREAS = {
  orders: { kinds: ['orders', 'voided', 'signoffs'] },
  money: { kinds: ['expenses', 'days', 'moves', 'accounts'] },
  stock: { kinds: ['stock', 'stockmoves', 'recipes', 'vendors', 'vendormoves', 'outs', 'customItems'] },
  staff: { kinds: ['people'], audit: { $ne: 'access' }, leave: true },
  access: { kinds: [], audit: 'access' },
  signin: { kinds: [] },
};
const AREA_OF = {};
for (const [area, { kinds }] of Object.entries(AREAS)) for (const k of kinds) AREA_OF[k] = area;
const KINDS = Object.keys(AREA_OF); // not 'customers': visit counts go up by themselves with an order
const SIDE = { barista: 'Counter', owner: 'POS Admin', waiter: 'Waiter', '': 'HR' };

const quoted = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const nameOf = (e) => String(e.displayName || e.firstName || 'Staff').trim();
/* before 1 Jan 2027 the journal had only the tablet and, in brackets, the person: "Chrome (Nayab Baig)" */
const labelled = (name) => new RegExp(`\\(${quoted(name.slice(0, 40))}\\)$`);
const NO_ACCOUNT = { account: { $in: [null, ''] } };

const people = async () =>
  (await Employee.find({ $or: [{ hrRole: 'admin' }, { access: { $ne: null } }] }).select('displayName firstName photoUrl hrRole deletedAt').sort({ displayName: 1 }).lean()).map((e) => ({
    id: String(e._id),
    name: nameOf(e),
    photoUrl: e.photoUrl || '',
    admin: e.hrRole === 'admin',
    gone: Boolean(e.deletedAt),
  }));

const readCursor = (s) => {
  if (!s) return {};
  try {
    const c = JSON.parse(Buffer.from(String(s), 'base64url').toString('utf8'));
    const id = (v) => (ID_RE.test(String(v || '')) ? String(v) : undefined);
    const j = Array.isArray(c.j) && c.j.length === 2 && c.j.every(Number.isFinite) ? c.j : undefined;
    return { j, a: id(c.a), e: id(c.e), l: id(c.l) };
  } catch {
    throw new AppError('Could not read where the list stopped. Refresh the page.', 400);
  }
};

const names = async (rows) => {
  const kinds = [];
  if (rows.some((r) => r.kind === 'recipes' || r.kind === 'stockmoves')) kinds.push('stock');
  if (rows.some((r) => r.kind === 'vendormoves')) kinds.push('vendors');
  const out = { stock: new Map(), vendors: new Map() };
  if (!kinds.length) return out;
  for (const r of await Record.find({ outlet: OUTLET, kind: { $in: kinds } }).select('kind id data.name').lean()) out[r.kind].set(r.id, r.data?.name);
  return out;
};

/** who: 'people' (everyone with an email), 'pin' (the shared PINs) or a person's id */
const list = async ({ who = 'people', area = '', removed = '', day = '', cursor = '' } = {}) => {
  const all = await people();
  const one = ID_RE.test(who) ? all.find((p) => p.id === who) : null;
  if (!one && who !== 'people' && who !== 'pin') throw new AppError('That person is not on the list', 404);
  if (area && !Object.hasOwn(AREAS, area)) throw new AppError('Unknown filter', 400);
  const only = removed === 'true';
  const at = cursor ? readCursor(cursor) : {};

  const range = {};
  if (day) {
    if (!DAY_RE.test(day)) throw new AppError('Pick a proper date', 400);
    const start = new Date(`${day}T00:00:00${TZ}`);
    range.$gte = start;
    range.$lt = new Date(start.getTime() + 86400000);
  }
  const dated = (key) => (day ? { [key]: range } : {});
  const before = (id) => (id ? { _id: { $lt: id } } : {});

  /* the tills */
  const kinds = area ? AREAS[area].kinds : KINDS;
  const mine = one ? [one] : all;
  const byPerson =
    who === 'pin'
      ? { ...NO_ACCOUNT, $or: [{ role: 'waiter' }, { role: 'barista', device: { $nin: all.map((p) => labelled(p.name)) } }] }
      : { $or: [{ account: one ? one.id : { $gt: '' } }, { ...NO_ACCOUNT, role: { $ne: 'waiter' }, device: { $in: mine.map((p) => labelled(p.name)) } }] };
  const journalQuery = {
    outlet: OUTLET,
    kind: { $in: kinds },
    u: { $gt: 1 }, // 1: the lists a new till fills in by itself
    id: { $ne: '__stock_rev__' },
    ...dated('at'),
    $and: [
      byPerson,
      ...(at.j ? [{ $or: [{ at: { $lt: new Date(at.j[0]) } }, { at: new Date(at.j[0]), rev: { $lt: at.j[1] } }] }] : []),
      ...(only ? [{ $or: [{ kind: 'voided' }, { 'data.deleted': { $in: [true, 'true'] }, kind: { $ne: 'outs' } }] }] : []),
    ],
  };

  const actor = one ? one.id : { $ne: null };
  const auditQuery = area ? { action: AREAS[area].audit } : {};
  if (only) {
    const offs = { action: 'access', summary: /^Switched sign-in off/ };
    const outs = { action: { $in: ['remove', 'deactivate'] } };
    auditQuery.$or = area === 'access' ? [offs] : area ? [outs] : [offs, outs];
  }
  const take = PAGE + 1;
  const [j, a, e, l] = await Promise.all([
    kinds.length ? Journal.find(journalQuery).sort({ at: -1, rev: -1 }).limit(take).lean() : [],
    Activity.find({ account: who === 'pin' ? '' : one ? one.id : { $gt: '' }, ...(area ? { area } : {}), ...(only ? { bad: true } : {}), ...dated('createdAt'), ...before(at.a) })
      .sort({ _id: -1 }).limit(take).lean(),
    who === 'pin' || (area && !AREAS[area].audit)
      ? []
      : EmployeeAudit.find({ actor, ...auditQuery, ...dated('createdAt'), ...before(at.e) })
          .populate('employee', 'displayName').sort({ _id: -1 }).limit(take).lean(),
    who === 'pin' || only || (area && !AREAS[area].leave)
      ? []
      : LeaveAudit.find({ actor, ...dated('createdAt'), ...before(at.l) })
          .populate('leaveRequest', 'leaveType fromDate toDate days').sort({ _id: -1 }).limit(take).lean(),
  ]);

  const merged = [
    ...j.map((r) => ({ from: 'j', key: r.rev, at: r.at, r })),
    ...a.map((r) => ({ from: 'a', key: String(r._id), at: r.createdAt, r })),
    ...e.map((r) => ({ from: 'e', key: String(r._id), at: r.createdAt, r })),
    ...l.map((r) => ({ from: 'l', key: String(r._id), at: r.createdAt, r })),
  ].sort((x, y) => y.at - x.at); // each log stays in its own order: the sort is stable
  const page = merged.slice(0, PAGE);

  const tills = page.filter((x) => x.from === 'j').map((x) => x.r);
  const [known, earlier] = await Promise.all([
    names(tills),
    Promise.all(tills.map((r) => Journal.findOne({ outlet: OUTLET, kind: r.kind, id: r.id, rev: { $lt: r.rev } }).sort({ rev: -1 }).select('data').lean())),
  ]);
  const was = new Map(tills.map((r, i) => [r.rev, earlier[i]?.data || null]));
  const byId = new Map(all.map((p) => [p.id, p]));

  const next = { ...at };
  const items = page.map(({ from, key, at: when, r }) => {
    next[from] = from === 'j' ? [when.getTime(), key] : key;
    const id = `${from}${key}`;
    if (from === 'j') {
      const doer = byId.get(r.account) || (r.role !== 'waiter' && all.find((p) => labelled(p.name).test(r.device || '')));
      const pinName = r.role === 'waiter' ? /\(([^()]+)\)$/.exec(r.device || '')?.[1] : '';
      return {
        id, at: when, area: AREA_OF[r.kind], side: SIDE[r.role] || '',
        who: doer ? { id: doer.id, name: doer.name } : { id: '', name: pinName || `${SIDE[r.role] || 'Till'} PIN` },
        ...describe(r.kind, was.get(r.rev), r.data, known),
      };
    }
    if (from === 'a') {
      return { id, at: when, area: r.area, side: r.area === 'signin' ? '' : SIDE[r.role] || '', who: { id: r.account, name: r.name || `${SIDE[r.role] || 'Till'} PIN` }, text: r.text, details: r.details || [], bad: Boolean(r.bad) };
    }
    const whose = byId.get(String(r.actor));
    const doer = { id: String(r.actor), name: whose?.name || r.actorName };
    if (from === 'e') {
      const access = r.action === 'access';
      const about = r.employee?.displayName;
      const [, did, open] = (access && /^(Gave sign-in as .*?|Changed permissions \(.*?\)): (.*)$/.exec(r.summary)) || [];
      return {
        id, at: when, area: access ? 'access' : 'staff', side: access ? 'Permissions' : 'HR', who: doer,
        text: access && about ? `${about}: ${did || r.summary}` : r.meta?.details?.length ? `Changed staff details of ${about || 'someone'}` : r.summary,
        details: open ? [{ k: 'Can open', from: '', to: open }] : r.meta?.details || [], bad: ['remove', 'deactivate'].includes(r.action) || /^Switched sign-in off/.test(r.summary),
      };
    }
    const leave = r.leaveRequest;
    const done = { submitted: 'Applied for leave for', hr_approve: 'Approved the leave of', hr_reject: 'Rejected the leave of' }[r.action] || `Leave (${r.action}) of`;
    return {
      id, at: when, area: 'staff', side: 'HR', who: doer, text: `${done} ${r.employeeName || 'someone'}`, bad: false,
      details: [
        ...(leave ? [{ k: 'Leave', from: '', to: `${leave.leaveType}, ${leave.fromDate}${leave.toDate !== leave.fromDate ? ` to ${leave.toDate}` : ''}` }] : []),
        ...(r.comment ? [{ k: 'Note', from: '', to: r.comment }] : []),
      ],
    };
  });

  return {
    items,
    people: all,
    next: merged.length > PAGE ? Buffer.from(JSON.stringify(next)).toString('base64url') : '',
  };
};

module.exports = { list, KINDS, AREAS };
