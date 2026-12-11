/* Order types, as Foodpanda's plugin API defines them:
   - pickup:  expeditionType "pickup"; the customer collects at the shop
   - own:     expeditionType "delivery" with a riderPickupTime; a Foodpanda rider collects
   - vendor:  expeditionType "delivery" with riderPickupTime null; our own rider delivers */
const orderTypeOf = (order) => {
  const exp = String(order?.expeditionType || '').toLowerCase();
  if (exp.includes('pickup')) return 'pickup';
  if (exp === 'delivery') return order?.delivery?.riderPickupTime ? 'own' : 'vendor';
  return 'unknown';
};

const MIN_LEAD_MS = 3 * 60000; /* Foodpanda refuses an acceptanceTime less than 2 minutes ahead */

const validMs = (iso) => {
  const ms = Date.parse(iso || '');
  return Number.isFinite(ms) ? ms : null;
};

/**
 * acceptanceTime for order_accepted. With minutes from the till, it is now + minutes.
 * Otherwise Foodpanda's own time for the type (rider pickup, customer pickup, delivery), and a
 * default prep time when there is none. Always at least MIN_LEAD_MS ahead, as an ISO string.
 */
const acceptanceTimeFor = (order, { now = Date.now(), minutes = null, defaultMinutes = 20 } = {}) => {
  let ms = null;
  const m = Number(minutes);
  if (Number.isFinite(m) && m > 0) {
    ms = now + Math.round(m) * 60000;
  } else {
    const type = orderTypeOf(order);
    if (type === 'own') ms = validMs(order?.delivery?.riderPickupTime) ?? validMs(order?.delivery?.expectedDeliveryTime);
    else if (type === 'vendor') ms = validMs(order?.delivery?.expectedDeliveryTime);
    else if (type === 'pickup') ms = validMs(order?.pickup?.pickupTime);
    if (ms == null) ms = now + defaultMinutes * 60000;
  }
  return new Date(Math.max(ms, now + MIN_LEAD_MS)).toISOString();
};

/* order_rejected reasons Foodpanda accepts, and the ones that make sense before acceptance at a burger shop */
const REJECT_REASONS = [
  'ADDRESS_INCOMPLETE_MISSTATED', 'BAD_WEATHER', 'BLACKLISTED', 'CARD_READER_NOT_AVAILABLE', 'CLOSED',
  'CONTENT_WRONG_MISLEADING', 'FOOD_QUALITY_SPILLAGE', 'FRAUD_PRANK', 'ITEM_UNAVAILABLE', 'LATE_DELIVERY',
  'MENU_ACCOUNT_SETTINGS', 'MOV_NOT_REACHED', 'NO_COURIER', 'NO_PICKER', 'NO_RESPONSE', 'OUTSIDE_DELIVERY_AREA',
  'TECHNICAL_PROBLEM', 'TEST_ORDER', 'TOO_BUSY', 'UNABLE_TO_FIND', 'UNABLE_TO_PAY', 'UNPROFESSIONAL_BEHAVIOUR',
  'WILL_NOT_WORK_WITH_PLATFORM', 'WRONG_ORDER_ITEMS_DELIVERED',
];

module.exports = { orderTypeOf, acceptanceTimeFor, REJECT_REASONS, MIN_LEAD_MS };
