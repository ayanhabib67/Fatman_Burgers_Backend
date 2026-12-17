/* Foodpanda UAT helper: runs the API test cases from Foodpanda's sheet ("Test Case - Direct
   Integration") that are calls we make ourselves, and prints each answer for the sheet.
   Uses the FOODPANDA_* settings in .env (run it on the server that holds them). Never prints the
   password, the plugin secret or an access token.

     npm run foodpanda:uat -- <case> [args]

   2.1.1   login                      log in with our credentials
   2.1.2   login-wrong | login-no-grant
   12.1.1  avail-bad-token            PUT availability with a made-up token
   12.1.2  avail-open                 open an open store
   12.1.3  avail-close [minutes]      CLOSED_UNTIL (default 30)
   12.1.4  avail                      GET the store's state (open or temporarily closed: 12.1.5)
   12.1.6  avail-bad-key | 12.1.7 avail-bad-rid | 12.1.8 avail-bad-state
   14.1.1  orders accepted [hours]    | 14.2.1 orders cancelled [hours]
   14.1.2  orders-bad-vendor | orders-bad-chain | orders-bad-status
   15.1.1  order <orderId>            | 15.1.2 order-bad-chain <orderId> | order-bad-id
           recent [n]                 our last n Foodpanda orders (code, token, number, status) */

const mongoose = require('mongoose');
const config = require('../config');
const client = require('../modules/foodpanda/services/middlewareClient');
const { remoteIdFor, vendors } = require('../modules/foodpanda/lib/vendors');

const [, , kase, ...args] = process.argv;
const fp = config.foodpanda;
const remoteId = (vendors()[0] || {}).remoteId || remoteIdFor(config.defaultOutlet);

const show = (label, method, url, out) => {
  const path = String(url).replace(fp.apiBase, '');
  console.log(`\n[${label}] ${method} ${path}`);
  console.log(`HTTP ${out.status}`);
  console.log(JSON.stringify(out.body, null, 2) || '(no body)');
};

const firstPlatform = async () => {
  const url = client.availabilityUrl(remoteId);
  const out = await client.call(url, undefined, { method: 'GET' });
  if (out.status !== 200 || !Array.isArray(out.body) || !out.body.length) {
    show('availability GET (needed first)', 'GET', url, out);
    throw new Error('could not read the store from Foodpanda');
  }
  return { url, p: out.body.find((x) => x.changeable !== false) || out.body[0] };
};

const putAvail = async (label, mutate, opts = {}) => {
  const { url, p } = await firstPlatform();
  const body = mutate({ platformKey: p.platformKey, platformRestaurantId: p.platformRestaurantId, availabilityState: 'OPEN' }, p);
  console.log(`body: ${JSON.stringify(body)}`);
  show(label, 'PUT', url, await client.call(url, body, { method: 'PUT', ...opts }));
};

const ordersCase = async (label, { status, vendor = remoteId, hours = 24, chainCode } = {}) => {
  const q = new URLSearchParams({ status, pastNumberOfHours: String(hours) });
  if (vendor) q.set('vendorId', vendor);
  const url = `${client.chainUrl('/orders/ids', chainCode)}?${q.toString()}`;
  show(label, 'GET', url, await client.call(url, undefined, { method: 'GET' }));
};

const CASES = {
  login: async () => {
    const out = await client.tryLogin({ username: fp.username, password: fp.password });
    show('2.1.1 login', 'POST', `${fp.apiBase}/v2/login`, out);
  },
  'login-wrong': async () => {
    const out = await client.tryLogin({ username: fp.username, password: 'wrong-password-for-uat' });
    show('2.1.2 login, wrong password', 'POST', `${fp.apiBase}/v2/login`, out);
  },
  'login-no-grant': async () => {
    const out = await client.tryLogin({ username: fp.username, password: fp.password, grantType: null });
    show('2.1.2 login, no grant_type', 'POST', `${fp.apiBase}/v2/login`, out);
  },
  avail: async () => {
    const url = client.availabilityUrl(remoteId);
    show('12.1.4 / 12.1.5 availability', 'GET', url, await client.call(url, undefined, { method: 'GET' }));
  },
  'avail-open': () => putAvail('12.1.2 OPEN', (b) => b),
  'avail-close': () =>
    putAvail('12.1.3 CLOSED_UNTIL', (b, p) => ({
      ...b,
      availabilityState: 'CLOSED_UNTIL',
      closedReason: (p.closingReasons || []).includes('OTHER') ? 'OTHER' : (p.closingReasons || ['OTHER'])[0],
      closingMinutes: Number(args[0]) || 30,
    })),
  'avail-bad-token': () => putAvail('12.1.1 invalid token', (b) => b, { token: 'invalid-token-for-uat' }),
  'avail-bad-key': () => putAvail('12.1.6 wrong platformKey', (b) => ({ ...b, platformKey: `${b.platformKey}-XXXXX` })),
  'avail-bad-rid': () => putAvail('12.1.7 wrong platformRestaurantId', (b) => ({ ...b, platformRestaurantId: `${b.platformRestaurantId}-XXXXX` })),
  'avail-bad-state': () => putAvail('12.1.8 invalid availabilityState', (b) => ({ ...b, availabilityState: 'OPEN-XXXX' })),
  orders: () => ordersCase(`14 orders ${args[0] || 'accepted'}`, { status: args[0] || 'accepted', hours: Number(args[1]) || 24 }),
  'orders-bad-vendor': () => ordersCase('14.1.2 wrong vendor id', { status: 'accepted', vendor: `${remoteId}-XXXXX` }),
  'orders-bad-chain': () => ordersCase('14.1.2 wrong chain code', { status: 'accepted', chainCode: `${fp.chainCode}-XXXXX` }),
  'orders-bad-status': () => ordersCase('14.1.2 invalid status', { status: 'delivered' }),
  order: async () => {
    if (!args[0]) throw new Error('give the order id (from "orders accepted")');
    const url = client.chainUrl(`/orders/${encodeURIComponent(args[0])}`);
    show('15.1.1 order details', 'GET', url, await client.orderDetails(args[0]));
  },
  'order-bad-chain': async () => {
    if (!args[0]) throw new Error('give the order id (from "orders accepted")');
    const chainCode = `${fp.chainCode}-XXXXX`;
    show('15.1.2 order details, wrong chain', 'GET', client.chainUrl(`/orders/${args[0]}`, chainCode), await client.orderDetails(args[0], { chainCode }));
  },
  'order-bad-id': async () => {
    const id = 'oma_00000000-0000-0000-0000-000000000000XXXX';
    show('15.1.2 order details, wrong order id', 'GET', client.chainUrl(`/orders/${id}`), await client.orderDetails(id));
  },
  recent: async () => {
    await mongoose.connect(config.mongoUri);
    const FoodpandaOrder = require('../modules/foodpanda/models/FoodpandaOrder');
    const rows = await FoodpandaOrder.find().sort({ createdAt: -1 }).limit(Number(args[0]) || 20).lean();
    rows.forEach((r) => {
      console.log(
        [new Date(r.createdAt).toISOString(), `#${r.posNo}`, r.code, r.type, r.status, r.cancelReason || r.rejectReason || '', `token ${r.token}`].filter(Boolean).join('  ')
      );
      (r.events || []).slice(-8).forEach((e) => console.log(`      ${new Date(e.at).toISOString()} ${e.type} ${e.detail || ''}`));
    });
    await mongoose.disconnect();
  },
};

const main = async () => {
  if (!kase || !CASES[kase]) {
    console.log(`cases: ${Object.keys(CASES).join(', ')}`);
    process.exitCode = kase ? 1 : 0;
    return;
  }
  if (kase !== 'recent' && (!fp.username || !fp.password)) throw new Error('FOODPANDA_USERNAME / FOODPANDA_PASSWORD not set in .env');
  if (/^(avail|orders|order)/.test(kase) && !fp.chainCode) throw new Error('FOODPANDA_CHAIN_CODE not set in .env');
  console.log(`Foodpanda middleware: ${fp.apiBase}   remoteId: ${remoteId}   chain: ${fp.chainCode || '(not set)'}`);
  await CASES[kase]();
};

main().catch((err) => {
  console.error(`\nfailed: ${err.message}`);
  process.exitCode = 1;
});
