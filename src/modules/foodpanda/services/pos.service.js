const Record = require('../../pos/models/Record');
const MenuItem = require('../../pos/models/MenuItem');
const { applyChanges } = require('../../pos/services/apply.service');
const { takeOrderNo } = require('../../pos/services/waiters.service');
const { withOutletLock } = require('../../../shared/utils/outletLock');
const { buildMenuIndex } = require('../lib/mapper');
const { tradingIso, tillDate, tillTime } = require('../lib/time');
const config = require('../../../config');

/* The bridge between the integration and the till's records. Every write goes through
   applyChanges under the outlet's lock, like a till's sync, as role 'integration', so the
   journal, revs and the tills' pulls all work as for any other order. */

const ROLE = 'integration';
const LABEL = 'foodpanda';

const menuFor = async (outlet) => buildMenuIndex(await MenuItem.find({ outlet }).lean());

/* the till's Foodpanda account (accounts are till records; config.js ACCOUNTS seeds "Foodpanda" as id 1) */
const accountIdFor = async (outlet, name = config.foodpanda.accountName) => {
  const rows = await Record.find({ outlet, kind: 'accounts' }).select('data').lean();
  const want = String(name || '').trim().toLowerCase();
  const hit = rows.find((r) => String(r.data?.name || '').trim().toLowerCase() === want && !r.data?.deleted);
  return hit ? hit.data.id : null;
};

/* an order id the till has not used: the till uses the ms clock too */
const freePosId = async (outlet, start = Date.now()) => {
  let id = Math.floor(start);
  for (let i = 0; i < 50; i += 1, id += 1) {
    const taken = await Record.exists({ outlet, kind: { $in: ['orders', 'voided'] }, id: String(id) });
    if (!taken) return id;
  }
  throw new Error('no free order id');
};

const nextNo = (outlet) => takeOrderNo(outlet);

const writeRecords = async (outlet, changes) => {
  const res = await applyChanges({ changes, label: LABEL, role: ROLE, outlet });
  return res;
};

/** Writes a new order. Throws if the record was refused (invalid shape). */
const insertOrder = async (outlet, record) =>
  withOutletLock(outlet, async () => {
    const res = await writeRecords(outlet, { orders: [record] });
    if (res.skipped) throw new Error('order record refused by validation');
    return res;
  });

/**
 * Changes a stored order with mutate(data) -> data|null and writes it with a later stamp.
 * Returns the new data, or null when the order is gone (voided) or mutate declined.
 */
const patchOrder = async (outlet, posId, mutate) =>
  withOutletLock(outlet, async () => {
    const id = String(posId);
    if (await Record.exists({ outlet, kind: 'voided', id })) return null;
    const current = await Record.findOne({ outlet, kind: 'orders', id }).lean();
    if (!current) return null;
    const data = JSON.parse(JSON.stringify(current.data));
    const next = mutate(data);
    if (!next) return null;
    next.u = Math.max(Date.now(), Number(current.u || 0) + 1);
    const res = await writeRecords(outlet, { orders: [next] });
    if (res.skipped) throw new Error('order update refused by validation');
    return next;
  });

/** Voids a stored order the way the till does (a 'voided' copy), e.g. Foodpanda cancelled it. */
const voidOrder = async (outlet, posId, reason, patchFp = null) =>
  withOutletLock(outlet, async () => {
    const id = String(posId);
    if (await Record.exists({ outlet, kind: 'voided', id })) return false;
    const current = await Record.findOne({ outlet, kind: 'orders', id }).lean();
    if (!current) return false;
    const now = Date.now();
    const opts = { timeZone: config.foodpanda.timeZone, cutoffHour: config.foodpanda.dayCutoffHour };
    const r = JSON.parse(JSON.stringify(current.data));
    if (patchFp && r.fp) Object.assign(r.fp, patchFp);
    r.voidedAt = tillTime(now, opts);
    r.voidedDate = tillDate(now, opts);
    r.voidedIso = tradingIso(now, opts);
    r.reason = String(reason || 'Foodpanda').slice(0, 80);
    r.voidedBy = 'Foodpanda';
    r.u = Math.max(now, Number(current.u || 0) + 1);
    /* the order record first gets the same Foodpanda status as its voided copy: once the voided
       copy exists the server takes no more writes to the order (and the tills drop it) */
    if (patchFp && current.data.fp) {
      const o = JSON.parse(JSON.stringify(current.data));
      Object.assign(o.fp, patchFp);
      o.u = r.u;
      await writeRecords(outlet, { orders: [o] });
      r.u += 1;
    }
    const res = await writeRecords(outlet, { voided: [r] });
    if (res.skipped) throw new Error('void refused by validation');
    return true;
  });

/** Sets fields of the order's fp (status shown on the tills). */
const setFp = (outlet, posId, fields) =>
  patchOrder(outlet, posId, (data) => {
    if (!data.fp) return null;
    let changed = false;
    Object.keys(fields).forEach((k) => {
      const v = fields[k];
      if (v === undefined) {
        if (k in data.fp) {
          delete data.fp[k];
          changed = true;
        }
      } else if (JSON.stringify(data.fp[k]) !== JSON.stringify(v)) {
        data.fp[k] = v;
        changed = true;
      }
    });
    return changed ? data : null;
  });

module.exports = { menuFor, accountIdFor, freePosId, nextNo, insertOrder, patchOrder, voidOrder, setFp };
