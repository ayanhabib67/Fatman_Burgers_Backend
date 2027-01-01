const KitchenPrint = require('../models/KitchenPrint');
const { findActiveDevice } = require('./auth.service');
const { getSetting, setSetting } = require('./settings.service');

/* Kitchen slips (10 Dec 2026).
   - claim: a device is about to print a kitchen slip (or a customer slip) for an order. The first
     to claim an order prints it; a later claim with different contents prints only the change; a
     void after printing prints a cancel. So a slip comes out once, whichever devices watch.
   - The owner can send every kitchen slip to a printer in the kitchen: a device there (or a window
     on the till's PC) runs as the kitchen printer and prints what comes in. Until then the till
     prints the waiters' kitchen slips on its own printer. */

const kitchenKey = (outlet) => `kitchen:${outlet}`;
const MAX_LINES = 80;

const kitchenState = async (outlet) => {
  const v = (await getSetting(kitchenKey(outlet))) || {};
  return { on: v.on === true, seen: Number(v.seen || 0) };
};

/* the kitchen printer device says it is alive with every sync */
const stationSeen = async (outlet) => {
  const k = kitchenKey(outlet);
  const v = (await getSetting(k)) || {};
  if (Date.now() - Number(v.seen || 0) < 15000) return;
  await setSetting(k, { ...v, seen: Date.now() });
};

const setKitchen = async (p = {}) => {
  const device = await findActiveDevice(p.token);
  if (!device) return { ok: false, error: 'auth' };
  if (device.role !== 'owner') return { ok: false, error: 'owner_only' };
  const k = kitchenKey(device.outlet);
  const v = (await getSetting(k)) || {};
  await setSetting(k, { ...v, on: p.on === true });
  return { ok: true, kitchen: await kitchenState(device.outlet) };
};

const cleanLines = (lines) =>
  (Array.isArray(lines) ? lines : []).slice(0, MAX_LINES).map((l) => ({
    k: String(l?.k || '').slice(0, 200),
    n: String(l?.n || '').slice(0, 80),
    q: Number.isFinite(Number(l?.q)) ? Number(l.q) : 0,
    x: String(l?.x || '').slice(0, 300),
  }));

const claim = async (p = {}) => {
  const device = await findActiveDevice(p.token);
  if (!device) return { ok: false, error: 'auth' };
  if (device.role === 'waiter') return { ok: false, error: 'not_for_waiters' };
  const outlet = device.outlet;
  const key = String(p.key || '');
  if (!/^[ks]:[0-9]{1,16}$/.test(key)) return { ok: false, error: 'bad_request' };
  const sig = String(p.sig || '').slice(0, 64);
  const lines = cleanLines(p.lines);
  const voided = p.voided === true;
  const by = String(device.staffName || device.label || '').slice(0, 60);

  const cur = await KitchenPrint.findOne({ outlet, key }).lean();
  if (!cur) {
    try {
      await KitchenPrint.create({ outlet, key, sig, lines, voided, by });
      /* a website order whose slip is out is being made (delivery/posBridge) */
      if (key.startsWith('k:') && !voided) await require('../../delivery/services/posBridge.service').kitchenStarted(outlet, key.slice(2));
      return { ok: true, print: voided ? '' : 'new' };
    } catch (e) {
      if (e && e.code === 11000) return { ok: true, print: '' };
      throw e;
    }
  }
  if (cur.voided) return { ok: true, print: '' };
  if (voided) {
    const r = await KitchenPrint.updateOne({ _id: cur._id, voided: false }, { $set: { voided: true, at: new Date(), by } });
    return { ok: true, print: r.modifiedCount ? 'void' : '', prev: cur.lines };
  }
  if (cur.sig === sig) return { ok: true, print: '' };
  /* only the claim that moves it from the old contents prints the change */
  const r = await KitchenPrint.updateOne({ _id: cur._id, sig: cur.sig }, { $set: { sig, lines, at: new Date(), by } });
  return { ok: true, print: r.modifiedCount ? 'change' : '', prev: cur.lines };
};

module.exports = { claim, setKitchen, kitchenState, stationSeen };
