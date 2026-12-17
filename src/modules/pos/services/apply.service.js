const Record = require('../models/Record');
const Journal = require('../models/Journal');
const { nextRev } = require('./rev.service');
const {
  RECORD_KINDS,
  isValidRecord,
  recordIdFor,
  dayFor,
} = require('./validate.service');

const winsAgainst = (kind, incoming, current) => {
  if (!current) return true;
  if (kind === 'voided') return false;

  const nextU = Number(incoming.u || 0);
  const curU = Number(current.u || 0);

  if (nextU > curU) return true;
  if (nextU < curU) return false;

  const curPay = current.data?.payment || 'Unpaid';
  const nextPay = incoming.payment || 'Unpaid';
  if (curPay === 'Unpaid' && nextPay !== 'Unpaid') return true;

  const nextDeleted = String(incoming.deleted || '') === 'true';
  const curDeleted = String(current.data?.deleted || '') === 'true';
  if (nextDeleted && !curDeleted) return true;

  return false;
};

/* A waiter's tablet (10 Dec 2026) may only ring orders to be paid at the till, in its waiter's
   name, and change those while they are still unpaid. Anything else is refused: the till takes
   the money and handles voids, refunds and everyone else's orders. */
const waiterRefuses = (raw, current, staff) => {
  if ((raw.payment || 'Unpaid') !== 'Unpaid') return 'paid';
  if (raw.via !== 'waiter' || raw.adj || raw.remake) return 'shape';
  if (!staff || raw.waiter !== staff) return 'not_yours';
  if (current) {
    const d = current.data || {};
    if ((d.payment || 'Unpaid') !== 'Unpaid') return 'paid';
    if (d.waiter !== staff) return 'not_yours';
    if (Number(d.no) !== Number(raw.no)) return 'shape';
  }
  return '';
};
/* ...and may sign off their own shift, and nobody else's. */
const waiterSignRefuses = (raw, current, staff) => {
  if (!staff || raw.name !== staff) return 'not_yours';
  if (current && (current.data || {}).name !== staff) return 'not_yours';
  return '';
};
const WAITER_WRITES = ['orders', 'signoffs'];

/* An order's `fp` (Foodpanda: token, status, times) belongs to the server: Foodpanda's webhooks
   and the integration write it, devices only read it. A device's copy may be stale, so on a
   device write the stored fp is kept, and a device cannot put an fp on an order of its own. */
const SERVER_ROLES = ['integration'];
const keepServerFields = (kind, raw, current, role) => {
  if (kind !== 'orders' || SERVER_ROLES.includes(role)) return { raw, changed: false };
  const stored = current?.data?.fp;
  if (stored) {
    if (JSON.stringify(raw.fp) === JSON.stringify(stored)) return { raw, changed: false };
    return { raw: { ...raw, fp: stored }, changed: true };
  }
  if (raw.fp !== undefined) {
    const copy = { ...raw };
    delete copy.fp;
    return { raw: copy, changed: true };
  }
  return { raw, changed: false };
};

/* Listeners told after an order is written (the Foodpanda module uses it to tell Foodpanda an
   order is ready when the kitchen marks it served). Called after the write, never awaited, so a
   slow listener cannot hold the outlet's lock. */
const orderListeners = [];
const onOrderWritten = (fn) => {
  if (typeof fn === 'function') orderListeners.push(fn);
};
const tellOrderWritten = (event) => {
  orderListeners.forEach((fn) => {
    setImmediate(() => {
      Promise.resolve()
        .then(() => fn(event))
        .catch((err) => console.error('[pos] order listener failed:', err?.message || err));
    });
  });
};

/* Staff credit (14 Dec 2026): the till may settle a credit in cash; cutting it from salary is the
   owner's. A till's copy that only carries the owner's salary settlement back unchanged is fine. */
const tillCreditRefuses = (raw, current) => {
  const paid = raw && raw.credit && raw.credit.paid;
  if (!paid || paid.by !== 'Salary') return '';
  const was = current && current.data && current.data.credit && current.data.credit.paid;
  return was && was.by === 'Salary' && Number(was.at) === Number(paid.at) ? '' : 'salary';
};

/**
 * Core LWW apply — Mongo rewrite of pos.apply (outlet-scoped).
 * Waiter tablets are held to waiterRefuses; the till and the owner write as before.
 */
const applyChanges = async ({ changes, label, role, outlet, staff = '' }) => {
  const mine = [];
  const back = [];
  const rejected = [];
  let skipped = 0;
  let seen = 0;

  const payload = changes && typeof changes === 'object' ? changes : {};

  for (const kind of RECORD_KINDS) {
    const list = Array.isArray(payload[kind]) ? payload[kind] : [];

    for (const sent of list) {
      let raw = sent;
      seen += 1;
      if (seen > 600) break;

      if (!isValidRecord(kind, raw)) {
        skipped += 1;
        continue;
      }

      // feed is server-only in original design — devices cannot upload it
      if (kind === 'feed') {
        skipped += 1;
        continue;
      }
      if (role === 'waiter' && !WAITER_WRITES.includes(kind)) {
        skipped += 1;
        continue;
      }

      const id = recordIdFor(kind, raw);
      let u = Number(raw.u || 0);
      const day = dayFor(kind, raw);

      if (kind === 'orders') {
        const voided = await Record.findOne({ outlet, kind: 'voided', id }).lean();
        if (voided) {
          back.push(voided.rev);
          continue;
        }
      }

      const current = await Record.findOne({ outlet, kind, id }).lean();
      if (role === 'waiter' && (kind === 'orders' ? waiterRefuses(raw, current, staff) : waiterSignRefuses(raw, current, staff))) {
        rejected.push(`${kind}:${id}`);
        if (current) back.push(current.rev);
        continue;
      }
      if (role === 'barista' && kind === 'orders' && tillCreditRefuses(raw, current)) {
        rejected.push(`${kind}:${id}`);
        if (current) back.push(current.rev);
        continue;
      }
      const wins = winsAgainst(kind, raw, current);

      if (!wins) {
        if (current) back.push(current.rev);
        continue;
      }

      const kept = keepServerFields(kind, raw, current, role);
      raw = kept.raw;
      if (kept.changed) {
        /* a later stamp than the device's copy, so the device takes the stored one back */
        u += 1;
        raw = { ...raw, u };
      }

      const rev = await nextRev();

      await Journal.create({
        rev,
        outlet,
        device: label,
        role,
        kind,
        id,
        u,
        data: raw,
      });

      await Record.findOneAndUpdate(
        { outlet, kind, id },
        {
          $set: {
            outlet,
            kind,
            id,
            u,
            day,
            data: raw,
            rev,
            device: label,
          },
        },
        { upsert: true, new: true }
      );

      mine.push(rev);
      /* the device's copy differs from what was stored: send it the stored one */
      if (kept.changed) back.push(rev);
      if (kind === 'orders' || kind === 'voided') {
        tellOrderWritten({ outlet, kind, id, role, label, before: current ? current.data : null, after: raw });
      }
    }
  }

  return { mine, back, skipped, rejected };
};

module.exports = {
  applyChanges,
  winsAgainst,
  waiterRefuses,
  waiterSignRefuses,
  keepServerFields,
  onOrderWritten,
  tillCreditRefuses,
};
