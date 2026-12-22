const Device = require('../models/Device');
const Record = require('../models/Record');
const WaiterPin = require('../models/WaiterPin');
const {
  ensureOutlet,
  getAuth,
  saveAuth,
  getEpoch,
} = require('./settings.service');
const { sha, randomToken, pinHash } = require('../../../shared/utils/crypto');
const { normalizeOutlet, isOutletOk } = require('../../../shared/utils/outlet');

const nowMs = () => Date.now();

const ping = async () => {
  const Setting = require('../models/Setting');
  const authRows = await Setting.find({
    $or: [{ key: 'auth' }, { key: { $regex: /^auth:/ } }],
  }).lean();

  const outlets = {};
  for (const row of authRows) {
    const outlet =
      row.key === 'auth' ? 'whipped' : String(row.key).replace(/^auth:/, '');
    const pins = row.value?.pins || {};
    outlets[outlet] = Boolean(pins.barista && pins.owner);
  }

  const fatmanReady = Boolean(outlets.fatman);
  const whippedReady = Boolean(outlets.whipped);

  return {
    ok: true,
    app: 'fatman-burgers-pos',
    v: 3,
    ready: whippedReady,
    outlets,
    fatmanReady,
    epoch: await getEpoch(),
  };
};

/* 'credit' (14 Dec 2026) is not a sign-in: it only opens the Credit tab on the counter (see creditUnlock). */
const setPin = async ({ outlet, role, pin, signOut = false }) => {
  const shop = normalizeOutlet(outlet, 'fatman');
  if (!['barista', 'owner', 'credit'].includes(role)) {
    throw new Error('role must be barista, owner or credit');
  }
  if (!/^[0-9]{4}$/.test(String(pin || ''))) {
    throw new Error('the PIN must be exactly 4 digits');
  }

  await ensureOutlet(shop);
  const auth = await getAuth(shop);
  auth.pins = auth.pins || {};
  auth.pv = auth.pv || { barista: 0, owner: 0 };
  auth.fail = auth.fail || {};

  auth.pins[role] = pinHash(auth.salt, role, pin);
  auth.pv[role] = Number(auth.pv[role] || 0) + 1;
  delete auth.fail[role];

  await saveAuth(shop, auth);
  await Device.updateMany(
    { outlet: shop, role },
    { $set: { fails: 0, lockedUntil: null } }
  );

  if (signOut) {
    await Device.updateMany(
      { outlet: shop, role, revoked: false, account: { $in: ['', null] } }, // people signed in by email have nothing to do with the PIN
      { $set: { revoked: true } }
    );
  }

  return `${shop} ${role} PIN saved`;
};

/* ---- waiter tablets (10 Dec 2026): a waiter signs in with their own PIN; the PIN says who it is ---- */
const lockWait = (auth, role, now) => {
  const fail = auth.fail?.[role] || {};
  if (Number(fail.last || 0) < now - 86400000) return 0;
  const until = Number(fail.until || 0);
  return until > now ? Math.ceil((until - now) / 1000) : 0;
};

/* same steps as the Counter and Owner PINs: ten wrong tries lock it for 2 minutes */
const noteFail = async (auth, outlet, role, now) => {
  let fail = auth.fail?.[role] || {};
  if (Number(fail.last || 0) < now - 86400000) fail = {};
  let count = Number(fail.count || 0) + 1;
  let rounds = Number(fail.rounds || 0);
  let until = 0;
  if (count >= 10) {
    until = now + 2 * 60000;
    rounds += 1;
    count = 0;
  }
  auth.fail = auth.fail || {};
  auth.fail[role] = { count, rounds, until, last: now };
  await saveAuth(outlet, auth);
  return until > now ? Math.ceil((until - now) / 1000) : 0;
};

/* The super admin can switch the Counter and Waiter PINs off on the Department permissions page: from
   then on everyone signs in with their own email. */
const pinsOn = (outlet) => require('../../access/access.service').pinsOn(outlet);

/* the people record the tills keep for this waiter, if it is still there */
const livePerson = async (outlet, personId) => {
  const rec = await Record.findOne({ outlet, kind: 'people', id: String(personId) }).select('data').lean();
  const d = rec && rec.data;
  if (!d || d.deleted === true || String(d.deleted || '') === 'true') return null;
  if ((d.role || 'waiter') !== 'waiter') return null;
  return d;
};

const waiterLogin = async (p, outlet) => {
  const pin = String(p.pin || '');
  if (!/^[0-9]{4}$/.test(pin)) return { ok: false, error: 'bad_pin' };
  await ensureOutlet(outlet);
  const auth = await getAuth(outlet);
  const now = nowMs();
  const wait = lockWait(auth, 'waiter', now);
  if (wait > 0) return { ok: false, error: 'locked', wait };

  const row = await WaiterPin.findOne({ outlet, pinHash: pinHash(auth.salt, 'waiter', pin), active: true }).lean();
  const person = row ? await livePerson(outlet, row.personId) : null;
  if (!row || !person) {
    const w = await noteFail(auth, outlet, 'waiter', now);
    return w > 0 ? { ok: false, error: 'locked', wait: w } : { ok: false, error: 'bad_pin' };
  }

  if (auth.fail?.waiter?.count) {
    auth.fail.waiter = { count: 0, rounds: Number(auth.fail.waiter.rounds || 0), until: 0, last: Number(auth.fail.waiter.last || 0) };
    await saveAuth(outlet, auth);
  }
  const name = String(person.name || row.name || 'Waiter').slice(0, 40);
  const token = randomToken();
  await Device.create({
    tokenHash: sha(token),
    role: 'waiter',
    outlet,
    staffId: String(row.personId),
    staffName: name,
    label: String(p.device?.label || 'waiter tablet').slice(0, 60),
  });
  return { ok: true, token, role: 'waiter', outlet, staff: { id: String(row.personId), name }, pv: auth.pv, v: 3 };
};

/* a waiter tablet locked: that sign-in ends here, so a lost tablet holds no live token */
const logoutDevice = async (p = {}) => {
  if (!p.token) return { ok: true };
  await Device.updateOne({ tokenHash: sha(p.token), role: 'waiter' }, { $set: { revoked: true } });
  return { ok: true };
};

const login = async (p = {}) => {
  /* the owner signs in with an email since 15 Dec 2026 (signIn); a 4-digit PIN no longer opens the dashboard */
  if (p.role === 'owner') return { ok: false, error: 'email_only' };
  if (!(await pinsOn(normalizeOutlet(p.outlet, 'fatman')))) return { ok: false, error: 'pins_off' };
  if (p.role === 'waiter') {
    const shop = normalizeOutlet(p.outlet, 'fatman');
    if (!isOutletOk(shop)) return { ok: false, error: 'bad_request' };
    return waiterLogin(p, shop);
  }
  const role = 'barista';
  const outlet = normalizeOutlet(p.outlet, 'fatman');
  if (!isOutletOk(outlet)) {
    return { ok: false, error: 'bad_request' };
  }

  await ensureOutlet(outlet);
  const auth = await getAuth(outlet);

  if (!auth?.pins?.[role]) {
    return { ok: false, error: 'not_set_up' };
  }

  const pinOk = pinHash(auth.salt, role, p.pin || '') === auth.pins[role];
  const now = nowMs();

  if (p.token) {
    const tokenHash = sha(p.token);
    const device = await Device.findOne({
      tokenHash,
      revoked: false,
      role,
      outlet,
      account: { $in: ['', null] },
    });

    if (device) {
      if (device.lockedUntil && device.lockedUntil.getTime() > now) {
        return {
          ok: false,
          error: 'locked',
          wait: Math.ceil((device.lockedUntil.getTime() - now) / 1000),
        };
      }

      if (pinOk) {
        device.fails = 0;
        device.lockedUntil = null;
        device.lastSeen = new Date();
        await device.save();
        return {
          ok: true,
          token: p.token,
          role,
          outlet,
          pv: auth.pv,
          v: 3,
        };
      }

      const fails = device.fails + 1;
      const mins = fails >= 5 ? Math.min(2, 2 ** Math.min(fails - 4, 4)) : 0;
      device.fails = fails;
      device.lockedUntil = mins > 0 ? new Date(now + mins * 60 * 1000) : null;
      await device.save();

      if (mins > 0) {
        return { ok: false, error: 'locked', wait: mins * 60 };
      }
      return { ok: false, error: 'bad_pin' };
    }
  }

  let fail = auth.fail?.[role] || {};
  if (Number(fail.last || 0) < now - 86400000) {
    fail = {};
  }

  const until = Number(fail.until || 0);
  if (until > now) {
    return {
      ok: false,
      error: 'locked',
      wait: Math.ceil((until - now) / 1000),
    };
  }

  if (!pinOk) {
    let count = Number(fail.count || 0) + 1;
    let rounds = Number(fail.rounds || 0);
    let nextUntil = 0;

    if (count >= 10) {
      nextUntil = now + 2 * 60000;
      rounds += 1;
      count = 0;
    }

    auth.fail = auth.fail || {};
    auth.fail[role] = {
      count,
      rounds,
      until: nextUntil,
      last: now,
    };
    await saveAuth(outlet, auth);

    if (nextUntil > 0) {
      return {
        ok: false,
        error: 'locked',
        wait: Math.ceil((nextUntil - now) / 1000),
      };
    }
    return { ok: false, error: 'bad_pin' };
  }

  auth.fail = auth.fail || {};
  auth.fail[role] = {
    count: 0,
    rounds: Number(fail.rounds || 0),
    until: 0,
    last: Number(fail.last || 0),
  };
  await saveAuth(outlet, auth);

  const token = randomToken();
  await Device.create({
    tokenHash: sha(token),
    role,
    outlet,
    label: String(p.device?.label || 'device').slice(0, 60),
  });

  return {
    ok: true,
    token,
    role,
    outlet,
    pv: auth.pv,
    v: 3,
  };
};

/*
 * Everyone signs in on the till with their own email and password (22 Dec 2026; the owner since 15 Dec).
 * What they get is what the Department permissions page gives them: one device token for each of the
 * till's three sides they may use (barista = Counter, waiter, owner = POS Admin), and an HR token when
 * they have anything in HR. The rights themselves are not in the token: they are read fresh every time.
 */
const SIDES = [
  ['barista', 'counter'],
  ['waiter', 'waiter'],
  ['owner', 'pos'],
];

const signIn = async (p = {}) => {
  const outlet = normalizeOutlet(p.outlet, 'fatman');
  if (!isOutletOk(outlet)) return { ok: false, error: 'bad_request' };
  // required here, not at the top: these modules load this one
  const { checkPassword } = require('../../access/access.service');
  const { rights, error, wait } = await checkPassword(p);
  if (!rights) return { ok: false, error, wait };

  await ensureOutlet(outlet);
  const label = String(p.device?.label || 'device').slice(0, 60);
  const old = p.tokens && typeof p.tokens === 'object' ? p.tokens : {};
  const tokens = {};
  let staff = null;
  for (const [role, department] of SIDES) {
    if (!rights.has(department)) continue;
    const extra = {};
    if (role === 'waiter') {
      /* the super admin is nobody on the waiter list */
      const person = rights.super ? null : await livePerson(outlet, rights.waiterId);
      if (!person) continue;
      staff = { id: rights.waiterId, name: String(person.name || rights.name).slice(0, 40) };
      extra.staffId = staff.id;
      extra.staffName = staff.name;
    }
    /* the same person on the same tablet keeps the token it already has */
    if (typeof old[role] === 'string' && old[role]) {
      const kept = await Device.findOneAndUpdate(
        { tokenHash: sha(old[role]), revoked: false, role, outlet, account: rights.id },
        { $set: { accessVer: rights.ver, lastSeen: new Date(), ...extra } }
      ).lean();
      if (kept) {
        tokens[role] = old[role];
        continue;
      }
    }
    tokens[role] = randomToken();
    await Device.create({ tokenHash: sha(tokens[role]), role, outlet, label, account: rights.id, accessVer: rights.ver, ...extra });
  }
  if (!Object.keys(tokens).length && !rights.has('hr')) return { ok: false, error: 'nothing_on' };

  const hr = rights.has('hr') ? { token: require('../../hr/services/auth.service').signToken(rights.id, rights.ver), name: rights.name } : null;
  const auth = await getAuth(outlet);
  return { ok: true, account: publicRights(rights), tokens, staff, hr, outlet, pv: auth?.pv, v: 3 };
};

/** What a till is told about the person holding it. */
const publicRights = (rights) => ({
  id: rights.id,
  name: rights.name,
  email: rights.email,
  role: rights.role,
  super: rights.super,
  perms: rights.perms,
});

/* A till page left open from before 22 Dec 2026 still calls this: the super admin only, as it was then. */
const ownerLogin = async (p = {}) => {
  const res = await signIn(p);
  if (!res.ok) return res;
  if (!res.account.super) return { ok: false, error: 'not_owner' };
  return { ok: true, token: res.tokens.owner, role: 'owner', outlet: res.outlet, pv: res.pv, v: 3, hr: res.hr };
};

/* before anyone signs in: does this till still offer the Counter and Waiter PINs? */
const signInWays = async (p = {}) => ({ ok: true, pins: await pinsOn(normalizeOutlet(p.outlet, 'fatman')) });

/**
 * The live device behind a token, with `can(...)` on it. An email sign-in ends when its person is
 * switched off, gets a new password, or loses that side of the till; a PIN sign-in ends when the PINs
 * are switched off (`lateOk` lets the sync take in what such a till had not sent yet).
 */
const findActiveDevice = async (token, { lateOk = false } = {}) => {
  if (!token) return null;
  const cutoff = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
  const device = await Device.findOne({
    tokenHash: sha(token),
    revoked: false,
    lastSeen: { $gt: cutoff },
  });
  if (!device) return null;

  if (device.account) {
    const rights = await require('../../access/access.service').rightsById(device.account);
    const side = SIDES.find(([role]) => role === device.role);
    if (!rights || rights.ver !== device.accessVer || !rights.has(side[1])) return null;
    device.rights = rights;
    device.can = rights.can;
    return device;
  }

  /* the dashboard is opened by email only; an owner token without a person is from the old Owner PIN */
  if (device.role === 'owner') return null;
  if (!(await pinsOn(device.outlet))) {
    if (!lateOk) return null;
    device.ended = true;
  }
  device.can = () => true;
  return device;
};

const setPinFromOwner = async (p = {}) => {
  const device = await findActiveDevice(p.token);
  if (!device) return { ok: false, error: 'auth' };
  if (device.role !== 'owner') return { ok: false, error: 'owner_only' };

  const role = p.role;
  const pin = String(p.pin || '');
  const signOut = p.signOut === true || p.signOut === 'true';

  if (!['barista', 'owner', 'credit'].includes(role) || !/^[0-9]{4}$/.test(pin)) {
    return { ok: false, error: 'bad_request' };
  }

  await setPin({
    outlet: device.outlet,
    role,
    pin,
    signOut,
  });

  const auth = await getAuth(device.outlet);
  return { ok: true, pv: auth.pv };
};

/* ---- the Credit tab on the counter (14 Dec 2026) ----
   The counter opens it with the Credit PIN the owner sets (the Owner PIN works too). The answer is a pass
   for this device that lasts 30 minutes; it reads earlier months of staff credit (history.creditMonth).
   The pass is signed with the PIN hashes, so a new Credit or Owner PIN ends every pass at once. */
const CREDIT_PASS_MS = 30 * 60000;
const creditPassSig = (auth, device, until) =>
  sha(`credit:${device._id}:${until}:${auth.salt}:${auth.pins?.credit || ''}:${auth.pins?.owner || ''}`);

const creditPassOk = (auth, device, pass) => {
  const [u, sig] = String(pass || '').split('.');
  const until = Number(u);
  const now = nowMs();
  if (!until || until < now || until > now + CREDIT_PASS_MS) return false;
  return sig === creditPassSig(auth, device, until);
};

const creditUnlock = async (p = {}) => {
  const device = await findActiveDevice(p.token);
  if (!device) return { ok: false, error: 'auth' };
  if (!['barista', 'owner'].includes(device.role)) return { ok: false, error: 'role' };
  const pin = String(p.pin || '');
  if (!/^[0-9]{4}$/.test(pin)) return { ok: false, error: 'bad_pin' };

  const auth = await getAuth(device.outlet);
  const pins = auth?.pins || {};
  if (!pins.credit && !pins.owner) return { ok: false, error: 'not_set_up' };
  const now = nowMs();
  const wait = lockWait(auth, 'credit', now);
  if (wait > 0) return { ok: false, error: 'locked', wait };

  const ok = (pins.credit && pinHash(auth.salt, 'credit', pin) === pins.credit) ||
    (pins.owner && pinHash(auth.salt, 'owner', pin) === pins.owner);
  if (!ok) {
    const w = await noteFail(auth, device.outlet, 'credit', now);
    return w > 0 ? { ok: false, error: 'locked', wait: w } : { ok: false, error: 'bad_pin' };
  }
  if (auth.fail?.credit?.count) {
    auth.fail.credit = { count: 0, rounds: Number(auth.fail.credit.rounds || 0), until: 0, last: Number(auth.fail.credit.last || 0) };
    await saveAuth(device.outlet, auth);
  }
  const until = now + CREDIT_PASS_MS;
  return { ok: true, pass: `${until}.${creditPassSig(auth, device, until)}`, mins: CREDIT_PASS_MS / 60000 };
};

module.exports = {
  ping,
  login,
  signIn,
  signInWays,
  publicRights,
  ownerLogin,
  logoutDevice,
  livePerson,
  setPin,
  setPinFromOwner,
  findActiveDevice,
  creditUnlock,
  creditPassOk,
};
