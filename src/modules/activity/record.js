const Activity = require('./Activity');
const { diff, pkr } = require('./tillWords');

/*
 * Writing down what people do outside the till's own records (1 Jan 2027). A route is watched: what was there
 * is read before it runs, and a line is kept once it has answered well. Keeping the line never holds up
 * or breaks the work itself.
 */
const save = async (row) => {
  try {
    await Activity.create(row);
  } catch (err) {
    console.error('[activity] could not keep a line:', err.message);
  }
};
const quiet = (fn) =>
  Promise.resolve()
    .then(fn)
    .catch((err) => {
      console.error('[activity]', err.message);
      return null;
    });

/** Calls `after(body)` when the answer has gone out and was a good one. */
const afterAnswer = (res, after) => {
  const json = res.json.bind(res);
  let body = null;
  res.json = (b) => {
    body = b;
    return json(b);
  };
  res.on('finish', () => {
    if (res.statusCode < 400 && body?.ok !== false) quiet(() => after(body));
  });
};

/* ---------- HR ---------- */
const model = (name) => require(`../hr/models/${name}`);
const person = (id) => model('Employee').findById(id).select('displayName leaveEntitlement leaveRemaining shift').lean();
const nameOf = (e) => e?.displayName || 'someone';
const f = (key) => (d) => d[key];
const plain = (d) => JSON.parse(JSON.stringify(d || {}));
const time = (v) => (v ? new Date(v).toLocaleString('en-GB', { timeZone: 'Asia/Karachi', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const SHIFT = [['Name', f('name')], ['Starts', f('dutyStart')], ['Ends', f('dutyEnd')], ['Days', (s) => (s.workingDays || []).map((d) => DAYS[d]).join(', ')], ['In use', (s) => s.active !== false]];
const OVERTIME = [['Work', f('task')], ['Started', f('startedAt'), time], ['Ended', f('endedAt'), time]];
const CORRECTION = [['Time in', f('proposedTimeIn')], ['Time out', f('proposedTimeOut')], ['Status', f('proposedStatus')], ['Reason', f('reason')]];
const MACHINE = [['Name', f('name')], ['Address', f('ipAddress')], ['Port', f('tcpPort')], ['In use', f('active')]];

const withPerson = (name) => async (id) => {
  const row = await model(name).findById(id).lean();
  return row && { ...row, who: nameOf(await person(row.employee)) };
};
const overtime = withPerson('OvertimeSession');
const correction = withPerson('Correction');

/* method, path, what to read first (given the id), what to say. Lines kept elsewhere are `null`. */
const HR = [
  ['POST', /^\/auth\/login$/, null, null],
  ['*', /^\/access(\/|$)/, null, null], // HrEmployeeAudit, and setPins in access.service
  ['POST', /^\/employees$/, null, null],
  ['PATCH', /^\/employees\/([^/]+)$/, null, null],
  ['POST', /^\/employees\/([^/]+)\/(activate|deactivate|remove)$/, null, null],
  ['POST', /^\/leave(\/[^/]+\/decide)?$/, null, null], // HrLeaveAudit
  ['POST', /^\/employees\/([^/]+)\/assign-shift$/, person, (was, now) => ({ text: `Gave ${nameOf(was)} the shift ${now.shift?.name || ''}`.trim() })],
  ['POST', /^\/departments$/, null, (was, now) => ({ text: `Added department ${now.name}` })],
  ['PATCH', /^\/departments\/([^/]+)$/, (id) => model('Department').findById(id).lean(), (was, now) => ({ text: `Changed department ${now.name}`, details: diff(was, now, [['Name', f('name')], ['In use', f('active')]]) })],
  ['POST', /^\/shifts$/, null, (was, now) => ({ text: `Added shift ${now.name}`, details: diff(null, now, SHIFT) })],
  ['PATCH', /^\/shifts\/([^/]+)$/, (id) => model('Shift').findById(id).lean(), (was, now) => ({ text: `Changed shift ${now.name}`, details: diff(was, now, SHIFT), bad: was?.active !== false && now.active === false })],
  ['PATCH', /^\/balances\/([^/]+)$/, person, (was, now) => ({ text: `Changed the leave balance of ${nameOf(now)}`, details: diff(was, now, [['Leave in a year', f('leaveEntitlement')], ['Leave left', f('leaveRemaining')]]) })],
  ['POST', /^\/holidays$/, null, (was, now) => ({ text: `Saved holiday ${now.name}, ${now.date}` })],
  ['DELETE', /^\/holidays\/([^/]+)$/, null, (was, now) => ({ text: `Removed holiday ${now.name}, ${now.date}`, bad: true })],
  ['POST', /^\/corrections$/, null, async (was, now) => ({ text: `Asked for an attendance correction for ${nameOf(await person(now.employee))}, ${now.workDate}`, details: diff(null, now, CORRECTION) })],
  ['POST', /^\/corrections\/([^/]+)\/decide$/, correction, (was, now) => ({ text: `${now.status === 'approved' ? 'Approved' : 'Rejected'} the attendance correction of ${was?.who || 'someone'}, ${now.workDate}`, details: (now.changeLog || []).map((c) => ({ k: { timeIn: 'Time in', timeOut: 'Time out', status: 'Status' }[c.field] || c.field, from: c.oldValue || '', to: c.newValue || '' })) })],
  ['POST', /^\/overtime$/, null, async (was, now) => ({ text: `Started overtime for ${nameOf(await person(now.employee))}`, details: diff(null, now, OVERTIME) })],
  ['POST', /^\/overtime\/([^/]+)\/end$/, overtime, (was, now) => ({ text: `Ended the overtime of ${was?.who || 'someone'}`, details: diff(was, now, OVERTIME) })],
  ['PATCH', /^\/overtime\/([^/]+)$/, overtime, (was, now) => ({ text: `Changed the overtime of ${was?.who || 'someone'}`, details: diff(was, now, OVERTIME) })],
  ['DELETE', /^\/overtime\/([^/]+)$/, overtime, (was) => ({ text: `Deleted the overtime of ${was?.who || 'someone'}`, details: diff(null, plain(was), OVERTIME), bad: true })],
  ['POST', /^\/devices$/, null, (was, now) => ({ text: `Added gate machine ${now.name}` })],
  ['PATCH', /^\/devices\/([^/]+)$/, (id) => model('Device').findById(id).lean(), (was, now) => ({ text: `Changed gate machine ${now.name}`, details: diff(was, now, MACHINE) })],
  ['POST', /^\/devices\/([^/]+)\/adms-resync$/, null, () => ({ text: 'Asked the gate machine for all punches again' })],
  ['POST', /^\/devices\/([^/]+\/)?(test|pull|pull-all)$/, null, null], // reads the machine, changes nothing
  ['POST', /^\/punches\/manual$/, null, (was, now, body) => ({ text: `Added a punch by hand, machine ID ${body.pin || body.zkUserPin || now.punch?.pin || ''}`.trim() })],
  ['POST', /^\/attendance\/run-worker$/, null, null],
  ['POST', /^\/attendance\/rebuild$/, null, async (was, now, body) => ({ text: `Worked out the attendance of ${nameOf(await person(body.employeeId))} again, ${body.workDate}` })],
];
const ruleFor = (method, path) => HR.find(([m, rx]) => (m === '*' || m === method) && rx.test(path));

/** After requireHrAuth, before the HR routes. A route nobody described is still written down. */
const watchHr = async (req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD') return next();
  const { _id, displayName } = req.hrUser; // the routes put another hrUser in its place
  const rule = ruleFor(req.method, req.path);
  if (rule && !rule[3]) return next();
  const path = req.path;
  const was = rule?.[2] ? plain(await quiet(() => rule[2](path.match(rule[1])[1]))) : null;
  const body = req.body || {};
  afterAnswer(res, async (sent) => {
    const now = plain(sent?.data);
    const line = rule ? await rule[3](was, now, body) : { text: `HR: ${req.method} ${path}` };
    await save({ account: String(_id), name: displayName, area: 'staff', ...line });
  });
  return next();
};

/* ---------- the till's calls that are not records ---------- */
const MenuItem = () => require('../pos/models/MenuItem');
const DEAL = [
  ['Price', f('price'), pkr],
  ['Inside', (d) => (d.parts || []).map((p) => `${p.qty} × ${p.name}`).join(', ')],
  ['On the menu', (d) => d.active !== false],
  ['Photo', (d) => d.imageUrl || undefined, () => 'changed'],
];
const readDeal = (id) => MenuItem().findById(id).lean();
const waiterName = async (p) => (await require('../pos/models/Record').findOne({ kind: 'people', id: String(p.id || '') }).lean())?.data?.name || 'a waiter';
const PIN = { barista: 'Counter', credit: 'Credit', owner: 'Owner' };

const TILL = {
  pos_deal_save: {
    was: (p) => p.id && readDeal(p.id),
    say: async (was, p, sent) => {
      const now = await readDeal(p.id || sent.deal?.id || sent.deal?._id) || (await MenuItem().findOne({ category: 'Deals', name: sent.deal?.n }).lean());
      return { area: 'stock', text: `${p.id ? 'Changed' : 'Added'} deal ${now?.name || ''}`.trim(), details: diff(was, now || {}, DEAL) };
    },
  },
  pos_deal_active: {
    say: async (was, p) => ({ area: 'stock', text: `Switched deal ${(await readDeal(p.id))?.name || ''} ${p.active === true ? 'on' : 'off'}`, bad: p.active !== true }),
  },
  pos_waiter_pin: {
    say: async (was, p) => ({ area: 'access', text: `${p.off === true ? 'Took away' : 'Set'} the tablet PIN of ${await waiterName(p)}`, bad: p.off === true }),
  },
  pos_kitchen_set: { say: (was, p) => ({ area: 'access', text: `Switched the kitchen printer ${p.on === true ? 'on' : 'off'}` }) },
  pos_set_pin: { say: (was, p) => ({ area: 'access', text: `Changed the ${PIN[p.role] || p.role} PIN` }) },
  menu_seed: { say: () => ({ area: 'stock', text: 'Put the default menu in' }) },
  menu_upsert: {
    was: (p) => MenuItem().findOne({ outlet: p.outlet || 'fatman', category: p.category || p.c, name: p.name || p.n }).lean(),
    say: (was, p, sent) => ({ area: 'stock', text: `Saved menu item ${p.name || p.n || sent.item?.n || ''}`, details: diff(was, { price: Number(p.price ?? p.p ?? was?.price) }, [['Price', f('price'), pkr]]) }),
  },
};

const signedIn = (account) => save({ account: String(account.id), name: account.name, area: 'signin', text: 'Signed in' });

/** Before a till call runs. `device` is who is asking, as findActiveDevice gives it. */
const watchTill = async (res, fn, p, findDevice) => {
  if (fn === 'pos_sign_in' || fn === 'pos_owner_login') {
    afterAnswer(res, (sent) => sent.account && signedIn(sent.account));
    return;
  }
  const rule = Object.hasOwn(TILL, fn) ? TILL[fn] : null;
  if (!rule) return;
  const device = await quiet(findDevice);
  if (!device) return;
  const was = rule.was ? plain(await quiet(() => rule.was(p))) : null;
  const old = was && Object.keys(was).length ? was : null;
  afterAnswer(res, async (sent) =>
    save({ account: device.account || '', name: device.rights?.name || device.staffName || '', role: device.role, ...(await rule.say(old, p, sent)) })
  );
};

/** For a file download, which answers without json. */
const tillDid = async (device, line) =>
  save({ account: device.account || '', name: device.rights?.name || '', role: device.role, ...line });

module.exports = { save, signedIn, watchHr, watchTill, tillDid, ruleFor };
