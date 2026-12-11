const Record = require('../models/Record');
const Device = require('../models/Device');
const WaiterPin = require('../models/WaiterPin');
const Setting = require('../models/Setting');
const { findActiveDevice } = require('./auth.service');
const { getAuth } = require('./settings.service');
const { pinHash } = require('../../../shared/utils/crypto');
const { seqKey } = require('../../../shared/utils/outlet');

/* Waiter tablets (10 Dec 2026). The owner gives each waiter their own 4-digit PIN; a waiter signs in
   on a tablet with it (auth.service waiterLogin), rings orders and sends them to the kitchen; the
   till takes the money. The waiters themselves are the tills' "people" records. */

const ownerDevice = async (token) => {
  const device = await findActiveDevice(token);
  if (!device) return { error: 'auth' };
  if (device.role !== 'owner') return { error: 'owner_only' };
  return { device };
};

const peopleWaiters = async (outlet) => {
  const rows = await Record.find({ outlet, kind: 'people' }).select('id data').lean();
  return rows
    .map((r) => r.data || {})
    .filter((d) => !(d.deleted === true || String(d.deleted || '') === 'true') && (d.role || 'waiter') === 'waiter')
    .map((d) => ({ id: String(d.id), name: String(d.name || '').slice(0, 40) }))
    .filter((d) => d.name)
    .sort((a, b) => a.name.localeCompare(b.name));
};

const listWaiters = async (p = {}) => {
  const { device, error } = await ownerDevice(p.token);
  if (error) return { ok: false, error };
  const [people, pins, seen] = await Promise.all([
    peopleWaiters(device.outlet),
    WaiterPin.find({ outlet: device.outlet, active: true }).select('personId').lean(),
    Device.aggregate([
      /* signed-out tablets count too: this is when the waiter last used one */
      { $match: { outlet: device.outlet, role: 'waiter' } },
      { $group: { _id: '$staffId', last: { $max: '$lastSeen' } } },
    ]),
  ]);
  const hasPin = new Set(pins.map((x) => x.personId));
  const lastSeen = new Map(seen.map((x) => [String(x._id), x.last]));
  return {
    ok: true,
    waiters: people.map((w) => ({ id: w.id, name: w.name, pin: hasPin.has(w.id), seen: lastSeen.get(w.id) ? new Date(lastSeen.get(w.id)).getTime() : 0 })),
  };
};

const setWaiterPin = async (p = {}) => {
  const { device, error } = await ownerDevice(p.token);
  if (error) return { ok: false, error };
  const outlet = device.outlet;
  const personId = String(p.id || '');
  const person = (await peopleWaiters(outlet)).find((w) => w.id === personId);
  if (!person) return { ok: false, error: 'not_found' };

  /* a changed or removed PIN ends that waiter's sign-ins at once */
  const signOut = () => Device.updateMany({ outlet, role: 'waiter', staffId: personId, revoked: false }, { $set: { revoked: true } });

  if (p.off === true) {
    await WaiterPin.updateOne({ outlet, personId }, { $set: { active: false } });
    await signOut();
    return { ok: true };
  }

  const pin = String(p.pin || '');
  if (!/^[0-9]{4}$/.test(pin)) return { ok: false, error: 'pin' };
  const auth = await getAuth(outlet);
  if (!auth?.salt) return { ok: false, error: 'not_set_up' };
  /* the Counter or Owner PIN on a waiter would hand a waiter the till */
  if (auth.pins?.barista === pinHash(auth.salt, 'barista', pin) || auth.pins?.owner === pinHash(auth.salt, 'owner', pin)) {
    return { ok: false, error: 'pin_in_use' };
  }
  const hash = pinHash(auth.salt, 'waiter', pin);
  const clash = await WaiterPin.findOne({ outlet, pinHash: hash, active: true, personId: { $ne: personId } }).select('_id').lean();
  if (clash) return { ok: false, error: 'pin_in_use' };

  try {
    await WaiterPin.findOneAndUpdate(
      { outlet, personId },
      { $set: { pinHash: hash, name: person.name, active: true } },
      { upsert: true }
    );
  } catch (e) {
    if (e && e.code === 11000) return { ok: false, error: 'pin_in_use' };
    throw e;
  }
  await signOut();
  return { ok: true };
};

/* The next order number, handed out once. Two waiter tablets and the till ring at the same
   time, so a number taken on a device alone could come out twice on the kitchen's slips. */
/* The outlet's next order number, atomically: also used for orders the server makes itself (Foodpanda). */
const takeOrderNo = async (outlet, seq = 0) => {
  const floor = Math.max(0, Math.floor(Number(seq) || 0));
  const row = await Setting.findOneAndUpdate(
    { key: seqKey(outlet) },
    [{ $set: { value: { $add: [{ $max: [{ $ifNull: ['$value', 0] }, floor] }, 1] } } }],
    { upsert: true, returnDocument: 'after', updatePipeline: true }
  ).lean();
  return Number(row.value);
};

const nextOrderNo = async (p = {}) => {
  const device = await findActiveDevice(p.token);
  if (!device) return { ok: false, error: 'auth' };
  return { ok: true, no: await takeOrderNo(device.outlet, p.seq) };
};

module.exports = { listWaiters, setWaiterPin, nextOrderNo, takeOrderNo, peopleWaiters };
