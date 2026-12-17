const Setting = require('../../pos/models/Setting');
const client = require('./middlewareClient');
const { remoteIdFor } = require('../lib/vendors');
const config = require('../../../config');

/* Opening and closing the shop on Foodpanda from the till (their "availability" API):
   GET tells, per platform, whether the store is open, what it may be set to and for how long;
   PUT changes it with the platformKey / platformRestaurantId the GET gave. Who changed it last is
   kept in a Setting so every till can show it. */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const STATES = ['OPEN', 'CLOSED_UNTIL', 'CLOSED_TODAY', 'CLOSED'];
const lastKey = (outlet) => `fp_availability_set:${outlet}`;

const answerText = (out) =>
  `HTTP ${out.status}${out.body?.code ? ` ${out.body.code}` : ''}${out.body?.message ? ` ${String(out.body.message).slice(0, 160)}` : ''}`;

const platformOf = (p = {}) => ({
  key: String(p.platformKey || ''),
  rid: String(p.platformRestaurantId || ''),
  type: String(p.platformType || ''),
  state: String(p.availabilityState || 'UNKNOWN'),
  until: String(p.closedUntil || ''),
  reason: String(p.closedReason || ''),
  changeable: p.changeable !== false,
  states: Array.isArray(p.availabilityStates) ? p.availabilityStates.map(String) : [],
  minutes: Array.isArray(p.closingMinutes) ? p.closingMinutes.map(Number).filter(Number.isFinite).sort((a, b) => a - b) : [],
  reasons: Array.isArray(p.closingReasons) ? p.closingReasons.map(String) : [],
});

const where = (outlet) => {
  if (!config.foodpanda.chainCode) return { error: 'no_chain' };
  const remoteId = remoteIdFor(outlet);
  if (!remoteId) return { error: 'no_vendor' };
  return { remoteId };
};

/** The store's state on Foodpanda now. 204 means "ask again in a moment": asked up to 3 times. */
const getAvailability = async (outlet) => {
  const w = where(outlet);
  if (w.error) return { ok: false, error: w.error };
  let out;
  try {
    for (let i = 0; i < 3; i += 1) {
      out = await client.call(client.availabilityUrl(w.remoteId), undefined, { method: 'GET' });
      if (out.status !== 204) break;
      await sleep(1500);
    }
  } catch (err) {
    return { ok: false, error: 'foodpanda', message: err.message };
  }
  if (out.status === 204) return { ok: false, error: 'foodpanda', message: 'Foodpanda has no answer yet, try again' };
  if (out.status !== 200 || !Array.isArray(out.body)) return { ok: false, error: 'foodpanda', message: answerText(out) };
  const last = await Setting.findOne({ key: lastKey(outlet) }).lean();
  return { ok: true, platforms: out.body.slice(0, 10).map(platformOf), last: last?.value || null };
};

/**
 * Opens or closes the store on every platform that allows a change.
 * @param {object} opts { state: OPEN|CLOSED_UNTIL|CLOSED_TODAY|CLOSED, minutes (CLOSED_UNTIL), reason, by }
 */
const setAvailability = async (outlet, { state, minutes = null, reason = '', by = '' } = {}) => {
  const want = String(state || '').toUpperCase();
  if (!STATES.includes(want)) return { ok: false, error: 'bad_request' };
  const now = await getAvailability(outlet);
  if (!now.ok) return now;
  const targets = now.platforms.filter((p) => p.changeable);
  if (!targets.length) return { ok: false, error: 'not_changeable', platforms: now.platforms };

  const { remoteId } = where(outlet);
  const results = [];
  for (const p of targets) {
    if (p.states.length && !p.states.includes(want)) {
      results.push({ key: p.key, ok: false, message: `${want} is not allowed for this store` });
      continue;
    }
    const body = { availabilityState: want, platformKey: p.key, platformRestaurantId: p.rid };
    if (want !== 'OPEN') {
      const r = String(reason || '').toUpperCase();
      body.closedReason = p.reasons.includes(r) ? r : p.reasons.includes('OTHER') || !p.reasons.length ? 'OTHER' : p.reasons[0];
    }
    if (want === 'CLOSED_UNTIL') {
      const m = Math.round(Number(minutes));
      if (!Number.isFinite(m) || m <= 0 || (p.minutes.length && !p.minutes.includes(m))) {
        results.push({ key: p.key, ok: false, message: `closing for ${minutes} minutes is not allowed` });
        continue;
      }
      body.closingMinutes = m;
    }
    let out;
    try {
      out = await client.call(client.availabilityUrl(remoteId), body, { method: 'PUT' });
    } catch (err) {
      results.push({ key: p.key, ok: false, message: err.message });
      continue;
    }
    results.push({ key: p.key, ok: out.status >= 200 && out.status < 300, message: out.status >= 200 && out.status < 300 ? '' : answerText(out) });
  }

  const ok = results.length > 0 && results.every((r) => r.ok);
  if (results.some((r) => r.ok)) {
    const value = { state: want, minutes: want === 'CLOSED_UNTIL' ? Math.round(Number(minutes)) : null, by: String(by).slice(0, 40), at: new Date().toISOString() };
    await Setting.updateOne({ key: lastKey(outlet) }, { $set: { value } }, { upsert: true });
    console.log(`[foodpanda] ${outlet}: store set to ${want}${value.minutes ? ` for ${value.minutes} min` : ''} by ${value.by || 'the till'}`);
  }
  const after = await getAvailability(outlet);
  return {
    ok,
    results,
    message: results.filter((r) => !r.ok).map((r) => r.message).join('; '),
    platforms: after.ok ? after.platforms : now.platforms,
    last: after.ok ? after.last : now.last,
  };
};

module.exports = { getAvailability, setAvailability, platformOf, STATES };
