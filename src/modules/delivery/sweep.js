const WebOrder = require('./models/WebOrder');
const bridge = require('./services/posBridge.service');
const { withOutletLock } = require('../../shared/utils/outletLock');
const { entry, push } = require('./services/util');

/*
 * Every 15 seconds: orders nobody accepted in time expire, and anything a stopped server left half done is finished.
 * Each step looks at what is in the database, so it is safe to run again.
 */
const sweep = async () => {
  await WebOrder.updateMany(
    { status: 'placed', 'pos.id': 0, acceptBy: { $lt: new Date() } },
    { $set: { status: 'expired', reason: 'The restaurant did not answer in time', 'pay.state': 'void', 'times.done': new Date() }, $push: push(entry('expired', 'Server', 'Nobody accepted it in time')) }
  );
  for (const w of await WebOrder.find({ status: 'placed', 'pos.id': { $gt: 0 } })) {
    await withOutletLock(w.outlet, async () => {
      const fresh = await WebOrder.findById(w._id);
      if (fresh?.status === 'placed') await bridge.finishAccept(fresh, 'Server');
    });
  }
  for (const w of await WebOrder.find({ status: { $in: ['confirmed', 'preparing', 'ready'] } })) {
    if (w.service === 'delivery' && w.pay.state === 'paid') await bridge.markPrepaid(w.outlet, w.pos.id); // nothing to do when it is in already
    await bridge.syncFromPos(w);
  }
  for (const w of await WebOrder.find({ status: 'cancelled', 'pos.id': { $gt: 0 }, updatedAt: { $gt: new Date(Date.now() - 86400000) } }).lean()) {
    await bridge.voidOrder(w.outlet, w.pos.id, w.reason, 'Website'); // does nothing when it is voided already
  }
};

let timer = null;
let busy = false;
const startSweep = () => {
  timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      await sweep();
    } catch (e) {
      console.error('[delivery] sweep:', e.message);
    } finally {
      busy = false;
    }
  }, 15000);
};
const stopSweep = () => clearInterval(timer);

module.exports = { sweep, startSweep, stopSweep };
