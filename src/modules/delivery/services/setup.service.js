const crypto = require('crypto');
const config = require('../../../config');
const Setting = require('../../pos/models/Setting');
const { getSetting, setSetting } = require('../../pos/services/settings.service');
const { isPlace, inside, km, readArea } = require('./geo');
const { PHASES } = require('./webCatalogue');
const { clockMins, mobile, clean } = require('./util');

/*
 * The owner's settings for online orders (POS Admin > Delivery > Setup). Nothing here is guessed: until the branch's
 * place, the area, the fees and the hours are filled in, delivery stays closed and the page lists what is missing.
 */
const OUTLET = 'fatman';
const key = (outlet) => `delivery:${outlet}`;
const seenKey = (outlet) => `delivery-seen:${outlet}`;

const DEFAULTS = {
  open: false, // the owner's switch for taking orders from the website at all
  delivery: true,
  pickup: true,
  branch: null, // { lat, lng }
  areaOn: true, // the pin must be inside the area
  area: [],
  radiusKm: 0, // 0: no cap
  phases: {}, // id -> { on, fee, min }
  hours: null, // { from: '12:00', to: '03:00' }; may pass midnight
  acceptMins: 10, // an order nobody accepted in this time expires
  tillMins: 3, // no till heard from for this long: the branch is not there, and no order is taken
  maxWaiting: 12, // orders waiting to be accepted, at most
  phone: '', // the branch's number, for a customer with a problem
};

const getSetup = async (outlet = OUTLET) => ({ ...DEFAULTS, ...((await getSetting(key(outlet))) || {}) });

const HOUR = /^([01]\d|2[0-3]):[0-5]\d$/;
const mins = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
const inHours = (hours, ms = Date.now()) => {
  if (!hours) return false;
  const [from, to, now] = [mins(hours.from), mins(hours.to), clockMins(ms)];
  return from <= to ? now >= from && now < to : now >= from || now < to;
};

const phaseList = (s) =>
  PHASES.map((p) => {
    const v = s.phases[p.id] || {};
    return { ...p, on: v.on === true, fee: Number.isFinite(v.fee) ? v.fee : null, min: Number.isFinite(v.min) ? v.min : 0 };
  });

/** What still has to be filled in, in the owner's words. */
const missing = (s) => {
  const out = [];
  if (!s.hours) out.push({ k: 'hours', t: 'Opening hours for online orders' });
  if (s.delivery) {
    if (!isPlace(s.branch)) out.push({ k: 'branch', t: "The branch's place on the map" });
    if (s.areaOn && !s.area.length) out.push({ k: 'area', t: 'The DHA delivery area' });
    if (!s.areaOn && !(s.radiusKm > 0)) out.push({ k: 'area', t: 'A delivery area or a distance limit' });
    const on = phaseList(s).filter((p) => p.on);
    if (!on.length) out.push({ k: 'phases', t: 'At least one DHA phase, with its delivery fee' });
    else if (on.some((p) => p.fee === null)) out.push({ k: 'phases', t: `Delivery fee for ${on.filter((p) => p.fee === null).map((p) => p.label).join(', ')}` });
  }
  return out;
};

/** Checks and saves what the owner changed. Returns { setup } or { error, message }. */
const saveSetup = async (outlet, p = {}) => {
  const s = await getSetup(outlet);
  const bad = (message) => ({ error: 'bad_value', message });
  for (const k of ['open', 'delivery', 'pickup', 'areaOn']) if (k in p) s[k] = p[k] === true;
  if ('branch' in p) {
    if (p.branch && !isPlace(p.branch)) return bad('That is not a place on the map');
    s.branch = p.branch ? { lat: p.branch.lat, lng: p.branch.lng } : null;
  }
  if ('area' in p) {
    if (Array.isArray(p.area) && !p.area.length) s.area = [];
    else {
      const r = readArea(p.area);
      if (r.error) return bad(r.error);
      s.area = r.area;
    }
  }
  const number = (v, lo, hi, whole = true) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi && (!whole || Number.isInteger(v));
  if ('radiusKm' in p) {
    if (!number(p.radiusKm, 0, 50, false)) return bad('The distance limit is 0 to 50 km');
    s.radiusKm = p.radiusKm;
  }
  for (const [k, lo, hi, what] of [
    ['acceptMins', 2, 60, 'Time to accept: 2 to 60 minutes'],
    ['tillMins', 1, 30, 'Till not answering: 1 to 30 minutes'],
    ['maxWaiting', 1, 100, 'Orders waiting: 1 to 100'],
  ]) {
    if (!(k in p)) continue;
    if (!number(p[k], lo, hi)) return bad(what);
    s[k] = p[k];
  }
  if ('hours' in p) {
    if (p.hours && !(HOUR.test(p.hours.from) && HOUR.test(p.hours.to) && p.hours.from !== p.hours.to)) return bad('Write the hours like 12:00 and 03:00');
    s.hours = p.hours ? { from: p.hours.from, to: p.hours.to } : null;
  }
  if ('phone' in p) s.phone = mobile(p.phone) || clean(p.phone, 20).replace(/[^\d+ -]/g, '');
  if ('phases' in p) {
    const out = {};
    for (const { id, label } of PHASES) {
      const v = p.phases?.[id];
      if (!v) continue;
      if (v.fee != null && !number(v.fee, 0, 5000)) return bad(`The fee for ${label} is a whole number of rupees`);
      if (v.min != null && !number(v.min, 0, 100000)) return bad(`The smallest order for ${label} is a whole number of rupees`);
      out[id] = { on: v.on === true, fee: v.fee ?? null, min: v.min ?? 0 };
    }
    s.phases = out;
  }
  await setSetting(key(outlet), s);
  return { setup: s };
};

/* ---- is anyone at the till? Every till that may accept orders asks for the queue every few seconds ---- */
const tillSeen = async (outlet) => {
  const at = Number(await getSetting(seenKey(outlet))) || 0;
  if (Date.now() - at > 8000) await setSetting(seenKey(outlet), Date.now());
};
const tillLive = async (outlet, s) => Date.now() - (Number(await getSetting(seenKey(outlet))) || 0) < s.tillMins * 60000;

/** Why the shop takes no order right now, or ''. */
const closedWhy = async (outlet, s, service = '') => {
  const WebOrder = require('../models/WebOrder');
  if (!s.open) return 'off';
  if (!inHours(s.hours)) return 'hours';
  if (service && !s[service]) return service === 'delivery' ? 'no_delivery' : 'no_pickup';
  if (service === 'delivery' && missing(s).length) return 'no_delivery';
  if (!(await tillLive(outlet, s))) return 'offline';
  if ((await WebOrder.countDocuments({ outlet, status: 'placed' })) >= s.maxWaiting) return 'busy';
  return '';
};

/** Is this pin somewhere we deliver? '' or the reason. */
const pinRefuses = (s, pin) => {
  if (!isPlace(pin)) return 'pin';
  if (s.areaOn && !inside(pin, s.area)) return 'outside';
  if (s.radiusKm > 0 && km(s.branch, pin) > s.radiusKm) return 'far';
  return '';
};

/** A secret of this database, made on first use, that the tracking keys are derived with. */
let secret = '';
const trackSecret = async () => {
  if (secret) return secret;
  await Setting.updateOne({ key: 'delivery-secret' }, { $setOnInsert: { value: crypto.randomBytes(32).toString('hex') } }, { upsert: true });
  secret = String(await getSetting('delivery-secret'));
  return secret;
};

const enabled = () => config.webOrders;

module.exports = { OUTLET, getSetup, saveSetup, missing, phaseList, inHours, tillSeen, tillLive, closedWhy, pinRefuses, trackSecret, enabled };
