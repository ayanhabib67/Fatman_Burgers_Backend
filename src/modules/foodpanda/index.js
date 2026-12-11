const routes = require('./foodpanda.routes');
const { onOrderWritten } = require('../pos/services/apply.service');
const actions = require('./services/actions.service');
const config = require('../../config');

/* Foodpanda POS integration (Direct flow). Plugin API at /api/v1/foodpanda; the till's accept and
   reject go through the POS RPC pos_fp; status updates to Foodpanda are retried by the worker. */

/* the kitchen marks a Foodpanda order served on any device: tell Foodpanda it is ready / gone */
onOrderWritten(({ outlet, kind, role, before, after }) => {
  if (!config.foodpanda.enabled || kind !== 'orders' || role === 'integration') return null;
  if (!after?.fp || !after.servedAt || before?.servedAt) return null;
  return actions.served(outlet, after.id, { by: String(after.servedBy || '').slice(0, 40) });
});

module.exports = {
  name: 'foodpanda',
  basePath: '/foodpanda',
  routes,
};
