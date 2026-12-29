const express = require('express');
const config = require('../../config');
const asyncHandler = require('../../shared/utils/asyncHandler');
const checkout = require('./services/checkout.service');
const riders = require('./services/rider.service');
const { limiter } = require('./services/util');

/*
 * /api/v1/web    the customer website: menu, quote, order, tracking. Open to anyone, limited per address.
 * /api/v1/rider  the riders' phones (/rider/ on the POS site), with a rider's own sign-in.
 * The till uses rpc pos_dlv_* (services/dispatch.service.js).
 *
 * Keys travel in headers, never in the address: addresses end up in the server's log.
 */
const STATUS = { not_found: 404, auth: 401, too_many: 429, locked: 429, off: 503, trip_over: 409, not_now: 409, changed: 409 };
const send = (res, r) => {
  res.set('Cache-Control', 'no-store');
  return r.error ? res.status(STATUS[r.error] || 422).json({ ok: false, ...r }) : res.json({ ok: true, ...r });
};
/* nginx puts the caller's real address in X-Real-IP; X-Forwarded-For can be written by the caller */
const ip = (req) => req.get('x-real-ip') || req.socket.remoteAddress || '';
const atMost = (max, mins, what) => {
  const over = limiter(max, mins * 60000);
  return (req, res, next) => (over(`${what}:${ip(req)}`) ? send(res, { error: 'too_many' }) : next());
};
const on = (req, res, next) => (config.webOrders ? next() : send(res, { error: 'off' }));
const run = (fn) => asyncHandler(async (req, res) => send(res, await fn(req)));

/* a mobile network puts many customers behind one address, so the limits leave room */
const web = express.Router();
web.use(on);
web.get('/shop', atMost(300, 10, 'shop'), run(() => checkout.shop()));
web.post('/quote', atMost(300, 10, 'quote'), run(async (req) => {
  const r = await checkout.quote(req.body);
  return r.error ? r : { quote: r.quote };
}));
web.post('/orders', atMost(40, 10, 'order'), run((req) => checkout.place(req.body)));
web.post('/orders/find', atMost(120, 10, 'find'), run((req) => checkout.find(req.body?.idem)));
web.get('/track', atMost(1200, 10, 'track'), run((req) => checkout.track(req.get('x-track-key'))));
web.post('/track/cancel', atMost(40, 10, 'cancel'), run((req) => checkout.cancel(req.get('x-track-key'))));

const rider = express.Router();
rider.use(on);
rider.post('/login', atMost(40, 10, 'login'), run((req) => riders.login(req.body)));
rider.use(asyncHandler(async (req, res, next) => {
  const header = req.get('authorization') || '';
  req.rider = await riders.byToken(header.startsWith('Bearer ') ? header.slice(7) : '');
  if (!req.rider) return send(res, { error: 'auth' });
  return next();
}));
rider.get('/me', run((req) => riders.me(req.rider)));
rider.post('/duty', run((req) => riders.setDuty(req.rider, req.body?.on === true)));
rider.post('/act', run((req) => riders.act(req.rider, req.body)));
rider.post('/fix', run((req) => riders.fix(req.rider, req.body)));
rider.post('/gps', run((req) => riders.gps(req.rider, req.body)));
rider.post('/logout', run(async (req) => {
  await riders.endSessions(req.rider._id, 'signed_out');
  return {};
}));

const router = express.Router();
/* the browser key for Google Maps on the till and the rider's page; restricted by site in Google's console */
router.get('/maps-key', (req, res) => res.json({ ok: true, key: config.googleMapsKey, mapbox: config.mapboxToken }));
router.use('/web', web);
router.use('/rider', rider);

module.exports = router;
