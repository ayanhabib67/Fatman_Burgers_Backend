const { findActiveDevice } = require('../../pos/services/auth.service');
const actions = require('./actions.service');
const config = require('../../../config');

/* The till's side: POST /api/v1/rpc/pos_fp { token, id, action, minutes?, reason?, message?, by? }.
   A signed-in till (barista or owner) accepts or rejects a Foodpanda order. Waiter tablets cannot. */

const ROLES = ['barista', 'owner'];

const handle = async (p = {}) => {
  if (!config.foodpanda.enabled) return { ok: false, error: 'disabled' };
  const device = await findActiveDevice(p.token);
  if (!device) return { ok: false, error: 'auth' };
  if (!ROLES.includes(device.role)) return { ok: false, error: 'role' };

  const id = Number(p.id);
  if (!Number.isFinite(id) || id <= 0) return { ok: false, error: 'bad_request' };
  const by = String(p.by || device.staffName || device.label || device.role).slice(0, 40);

  switch (p.action) {
    case 'accept':
      return actions.accept(device.outlet, id, { minutes: p.minutes, by });
    case 'reject':
      return actions.reject(device.outlet, id, { reason: String(p.reason || ''), message: p.message, by });
    default:
      return { ok: false, error: 'bad_request' };
  }
};

module.exports = { handle };
