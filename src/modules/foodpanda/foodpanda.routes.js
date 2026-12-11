const express = require('express');
const { pluginAuth } = require('./middleware/pluginAuth');
const webhook = require('./services/webhook.service');

/* Plugin API (Foodpanda -> us), mounted at /api/v1/foodpanda. The base URL given to Foodpanda is
   https://<host>/api/v1/foodpanda/ and they add the paths below.
   Foodpanda treats only 200, 201, 202, 400, 401, 429, 450, 500 and 502 as expected answers, and
   retries 429/5xx; so every error here is one of those, never the app's usual 404/409/422. */

const router = express.Router();

const run = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);

router.use(pluginAuth);

router.post(
  '/order/:remoteId',
  run(async (req, res) => {
    try {
      const body = await webhook.dispatch(req.params.remoteId, req.body);
      return res.status(200).json(body);
    } catch (err) {
      if (err instanceof webhook.PluginError) {
        console.warn(`[foodpanda] dispatch refused (${err.status}): ${err.message}`);
        return res.status(err.status).json({ reason: err.reason || 'TECHNICAL_PROBLEM', message: err.message });
      }
      throw err;
    }
  })
);

router.put(
  '/remoteId/:remoteId/remoteOrder/:remoteOrderId/posOrderStatus',
  run(async (req, res) => {
    const found = await webhook.statusUpdate(req.params.remoteId, req.params.remoteOrderId, req.body || {});
    if (!found) return res.status(404).json({ message: 'order not found' });
    return res.status(200).json({ message: 'ok' });
  })
);

router.put(
  '/remoteId/:remoteId/availability',
  run(async (req, res) => {
    const known = await webhook.availability(req.params.remoteId, req.body || {});
    if (!known) return res.status(404).json({ message: 'vendor not found' });
    return res.status(200).json({ message: 'ok' });
  })
);

/* Errors inside the plugin API: 500, so Foodpanda retries; never leak internals. */
// eslint-disable-next-line no-unused-vars
router.use((err, req, res, next) => {
  if (err?.type === 'entity.parse.failed') return res.status(400).json({ reason: 'TECHNICAL_PROBLEM', message: 'invalid JSON' });
  console.error(`[foodpanda] ${req.method} ${req.originalUrl} failed:`, err?.message || err);
  return res.status(500).json({ message: 'internal error' });
});

module.exports = router;
