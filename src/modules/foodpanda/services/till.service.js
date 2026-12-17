const { findActiveDevice } = require('../../pos/services/auth.service');
const actions = require('./actions.service');
const availability = require('./availability.service');
const config = require('../../../config');

/* The till's side: POST /api/v1/rpc/pos_fp { token, action, ... }. A signed-in till (barista or
   owner) answers Foodpanda orders and opens or closes the store on Foodpanda. Waiter tablets cannot.
     accept     { id, minutes?, adjust? }   adjust = move the rider's time first (-10, -5, +5, +10)
     reject     { id, reason, message? }
     adjust     { id, minutes }             move the rider's time on its own (before accepting only)
     modify     { id, changes: [{ fpid, q }] }   fewer of a product (q) or none (q = 0)
     avail      {}                          the store's state on Foodpanda
     avail_set  { state, minutes?, reason? } */

const ROLES = ['barista', 'owner'];
const NEEDS_ID = ['accept', 'reject', 'adjust', 'modify'];

const handle = async (p = {}) => {
  if (!config.foodpanda.enabled) return { ok: false, error: 'disabled' };
  const device = await findActiveDevice(p.token);
  if (!device) return { ok: false, error: 'auth' };
  if (!ROLES.includes(device.role)) return { ok: false, error: 'role' };

  const id = Number(p.id);
  if (NEEDS_ID.includes(p.action) && (!Number.isFinite(id) || id <= 0)) return { ok: false, error: 'bad_request' };
  const by = String(p.by || device.staffName || device.label || device.role).slice(0, 40);
  const outlet = device.outlet;

  switch (p.action) {
    case 'accept':
      return actions.accept(outlet, id, { minutes: p.minutes, adjust: p.adjust, by });
    case 'reject':
      return actions.reject(outlet, id, { reason: String(p.reason || ''), message: p.message, by });
    case 'adjust':
      return actions.adjustPrep(outlet, id, { minutes: p.minutes, by });
    case 'modify':
      return actions.modify(outlet, id, { changes: p.changes, by });
    case 'avail':
      return availability.getAvailability(outlet);
    case 'avail_set':
      return availability.setAvailability(outlet, { state: p.state, minutes: p.minutes, reason: p.reason, by });
    default:
      return { ok: false, error: 'bad_request' };
  }
};

module.exports = { handle };
