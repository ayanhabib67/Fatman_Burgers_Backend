const Record = require('../models/Record');
const Device = require('../models/Device');
const { applyChanges } = require('./apply.service');
const { bumpSeq, getAuth, getEpoch } = require('./settings.service');
const { findActiveDevice, livePerson, publicRights } = require('./auth.service');
const WaiterPin = require('../models/WaiterPin');
const { kitchenState, stationSeen } = require('./kitchen.service');
const { creditItems, priceArrivals } = require('./vendor.service');
const { withOutletLock } = require('../../../shared/utils/outletLock');

const PULL_LIMIT = 400;

const buildPullQuery = ({ outlet, cursor, minDay, mine, back }) => {
  const branches = [];

  if (back.length) {
    branches.push({ rev: { $in: back } });
  }

  const since = {
    rev: { $gt: cursor },
  };
  if (mine.length) {
    since.rev = { $gt: cursor, $nin: mine };
  }

  if (cursor === 0 && minDay) {
    branches.push({
      ...since,
      $or: [
        { day: '' },
        { day: { $gte: minDay } },
        { kind: 'orders', 'data.payment': 'Unpaid' },
        /* credit not yet settled stays on every till, like an unpaid tab, until the owner settles it */
        { kind: 'orders', 'data.payment': 'Credit', 'data.credit.paid': { $exists: false } },
      ],
    });
  } else {
    branches.push(since);
  }

  return {
    outlet,
    $or: branches,
  };
};

/* what a waiter's tablet reads: orders and what the menu needs, not the books */
const WAITER_READS = ['orders', 'voided', 'people', 'outs', 'customItems', 'signoffs'];

/* the tablet, and who is on it */
const byLabel = (device) => {
  const name = device.staffName || device.rights?.name || '';
  return name ? `${device.label} (${name})` : device.label;
};

const sync = async (p = {}) => {
  const device = await findActiveDevice(p.token, { lateOk: true });
  if (!device) {
    return { ok: false, error: 'auth' };
  }
  if (device.role === 'waiter') {
    /* the owner took this waiter's PIN away, or the waiter is gone: the sign-in ends */
    const pinOn = Boolean(device.account) || (await WaiterPin.exists({ outlet: device.outlet, personId: device.staffId, active: true }));
    if (!pinOn || !(await livePerson(device.outlet, device.staffId))) {
      await Device.updateOne({ _id: device._id }, { $set: { revoked: true } });
      return { ok: false, error: 'auth' };
    }
  }
  if (p.station === true && device.role !== 'waiter') await stationSeen(device.outlet);

  return withOutletLock(device.outlet, async () => {
    const { mine, back, skipped, rejected } = await applyChanges({
      changes: p.changes || {},
      label: byLabel(device),
      role: device.role,
      outlet: device.outlet,
      staff: device.staffName,
      can: device.rights ? device.can : null,
      account: device.account || '',
    });
    /* weighed in without a price: a vendor's rate prices it, and this till reads that back below */
    const waiting = (Array.isArray(p.changes?.expenses) ? p.changes.expenses : []).filter((e) => e?.np && e.s).map((e) => String(e.id));
    if (waiting.length) await priceArrivals(device.outlet, waiting);
    /* the PINs were switched off: what this till still held is in, and its sign-in ends here */
    if (device.ended) return { ok: false, error: 'auth', why: 'pins_off' };

    const seq = await bumpSeq(device.outlet, p.seq);

    let cursor = Math.max(Number(p.cursor || 0), 0);
    let reset = false;

    const headRow = await Record.findOne({ outlet: device.outlet })
      .sort({ rev: -1 })
      .select('rev')
      .lean();
    const head = headRow ? Number(headRow.rev) : 0;

    if (cursor > head) {
      cursor = 0;
      reset = true;
    }

    const minDay = String(p.minDay || '');
    const pullQuery = buildPullQuery({
      outlet: device.outlet,
      cursor,
      minDay,
      mine,
      back,
    });
    if (device.role === 'waiter') pullQuery.kind = { $in: WAITER_READS };

    const candidates = await Record.find(pullQuery)
      .sort({ rev: 1 })
      .limit(PULL_LIMIT)
      .lean();

    const orderIds = candidates.filter((r) => r.kind === 'orders').map((r) => r.id);
    const voidIds = new Set(
      orderIds.length
        ? (
            await Record.find({
              outlet: device.outlet,
              kind: 'voided',
              id: { $in: orderIds },
            })
              .select('id')
              .lean()
          ).map((r) => r.id)
        : []
    );

    const backSet = new Set(back);
    const mineSet = new Set(mine);
    const rows = [];
    let last = cursor;

    for (const row of candidates) {
      if (row.kind === 'orders' && voidIds.has(row.id)) continue;
      if (mineSet.has(row.rev) && !backSet.has(row.rev)) continue;
      rows.push([row.kind, row.data]);
      last = Math.max(last, Number(row.rev));
    }

    const more = candidates.length >= PULL_LIMIT;
    const nextCursor = more ? Math.max(last, cursor) : head;

    const tenMinAgo = new Date(Date.now() - 10 * 60 * 1000);
    if (!device.lastSeen || device.lastSeen < tenMinAgo) {
      await Device.updateOne({ _id: device._id }, { $set: { lastSeen: new Date() } });
    }

    const auth = await getAuth(device.outlet);

    return {
      ok: true,
      rows,
      cursor: nextCursor,
      more,
      seq,
      pv: auth?.pv || { barista: 0, owner: 0 },
      role: device.role,
      outlet: device.outlet,
      epoch: await getEpoch(),
      reset,
      skipped,
      rejected,
      kitchen: await kitchenState(device.outlet),
      credit: device.role === 'waiter' ? undefined : await creditItems(device.outlet),
      account: device.rights ? publicRights(device.rights) : undefined,
      staff: device.role === 'waiter' ? { id: device.staffId, name: device.staffName } : undefined,
      now: Date.now(),
    };
  });
};

module.exports = { sync };
