const FoodpandaOrder = require('../models/FoodpandaOrder');
const pos = require('./pos.service');

/* An order Foodpanda cancelled leaves the tills the same way whichever way we learn of it:
   - Foodpanda calls our status endpoint with ORDER_CANCELLED (after we accepted it)
   - nobody answered it before Foodpanda's expiry time (Foodpanda cancels it and does not call us)
   - customer care cancelled it before we answered (Foodpanda does not call us either): we see it
     on Foodpanda's list of cancelled orders, or when our accept/reject is refused as CANCELLED */

const event = (type, detail = '') => ({
  $push: { events: { $each: [{ at: new Date(), type, detail: String(detail).slice(0, 300) }], $slice: -60 } },
});

const TILL_TEXT = {
  expired: 'Foodpanda cancelled it: not answered in time',
  swept: 'Foodpanda cancelled it before it was answered',
  conflict: 'Foodpanda had already cancelled it',
};

/**
 * Marks the order cancelled and voids it on the tills. Safe to call again.
 * @param {object} fpo     FoodpandaOrder (document or lean)
 * @param {object} opts    { source: 'foodpanda'|'expired'|'swept'|'conflict', message }
 * Throws when the till void fails (the caller decides: Foodpanda's call answers 500 and is resent).
 */
const cancelOrder = async (fpo, { source = 'foodpanda', message = '' } = {}) => {
  const msg = String(message || '').slice(0, 200);
  const why = source === 'foodpanda' ? msg : source;
  if (fpo.status !== 'cancelled') {
    await FoodpandaOrder.updateOne(
      { _id: fpo._id, status: { $ne: 'cancelled' } },
      { $set: { status: 'cancelled', pending: null, cancelReason: why.slice(0, 120) }, ...event('cancelled', `${source}${msg ? ` ${msg}` : ''}`) }
    );
    fpo.status = 'cancelled';
    console.log(`[foodpanda] ${fpo.outlet} #${fpo.posNo || fpo.posId} (${fpo.code}) cancelled (${source})`);
  }
  const reason = TILL_TEXT[source] || `Foodpanda cancelled${msg ? `: ${msg}` : ''}`;
  /* voidOrder does nothing for an order already voided, or one that never reached the tills */
  await pos.voidOrder(fpo.outlet, fpo.posId, reason, { st: 'cancelled', why: (source === 'foodpanda' ? msg : source).slice(0, 80) });
};

module.exports = { cancelOrder };
