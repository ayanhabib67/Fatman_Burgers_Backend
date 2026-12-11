/* Foodpanda integration, end to end on this machine: the real Express app and services against a
   throwaway local database, with a fake Foodpanda middleware on 127.0.0.1 standing in for theirs.
   Run: npm run test:foodpanda:flow   (needs mongod on 127.0.0.1:27017; the test DB is dropped after) */

const TEST_DB = 'mongodb://127.0.0.1:27017/fatman_fp_itest';
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = TEST_DB;
process.env.FOODPANDA_ENABLED = 'true';
process.env.FOODPANDA_PLUGIN_SECRET = 'test-plugin-secret';
process.env.FOODPANDA_USERNAME = 'test-user';
process.env.FOODPANDA_PASSWORD = 'test-pass';
process.env.FOODPANDA_OUTLETS = 'fatman';
process.env.FOODPANDA_ALLOWED_IPS = '';
process.env.FOODPANDA_AUTO_ACCEPT = 'false';

const assert = require('assert');
const http = require('http');
const mongoose = require('mongoose');
const config = require('../../../config');

if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/fatman_fp_itest$/.test(config.mongoUri)) {
  console.error(`refusing to run against ${config.mongoUri}`);
  process.exit(1);
}

const createApp = require('../../../app');
const MenuItem = require('../../pos/models/MenuItem');
const Record = require('../../pos/models/Record');
const Device = require('../../pos/models/Device');
const FoodpandaOrder = require('../models/FoodpandaOrder');
const actions = require('../services/actions.service');
const client = require('../services/middlewareClient');
const { sha } = require('../../../shared/utils/crypto');
const { middlewareJwt, fpOrder } = require('./fixtures');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
const step = async (name, fn) => {
  await fn();
  passed += 1;
  console.log(`  ok  ${name}`);
};

/* ---- the fake Foodpanda middleware ---- */
const fake = { calls: [], logins: 0, script: [] };
const fakeServer = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => {
    raw += c;
  });
  req.on('end', () => {
    if (req.url === '/v2/login') {
      fake.logins += 1;
      const form = new URLSearchParams(raw);
      if (form.get('username') !== 'test-user' || form.get('password') !== 'test-pass' || form.get('grant_type') !== 'client_credentials') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end('{"code":"UNAUTHORIZED"}');
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ access_token: `tok-${fake.logins}`, token_type: 'Bearer', expires_in: 1800 }));
    }
    let body = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      body = { unparsable: raw };
    }
    fake.calls.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
    const next = fake.script.shift() || { status: 200, body: { message: 'Order status successfully changed.' } };
    res.writeHead(next.status, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(next.body || {}));
  });
});

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));

const run = async () => {
  const fakePort = await listen(fakeServer);
  const FAKE = `http://127.0.0.1:${fakePort}`;
  config.foodpanda.apiBase = FAKE;
  client.resetTokenCache();

  await mongoose.connect(TEST_DB);
  await mongoose.connection.db.dropDatabase();
  await Promise.all([FoodpandaOrder.init(), Record.init(), MenuItem.init(), Device.init()]);

  const appServer = http.createServer(createApp());
  const appPort = await listen(appServer);
  const API = `http://127.0.0.1:${appPort}/api/v1`;

  const jwt = middlewareJwt(config.foodpanda.pluginSecret);
  const plugin = (method, path, body, token = jwt) =>
    fetch(`${API}/foodpanda${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
  const rpc = (fn, p) =>
    fetch(`${API}/rpc/${fn}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ p }) }).then((r) => r.json());

  /* the shop: its menu, the Foodpanda account the tills seeded, and a signed-in till and waiter */
  const og = await MenuItem.create({ outlet: 'fatman', category: 'Burgers', name: 'OG Smash Double', price: 1649, cost: 829 });
  await MenuItem.create({ outlet: 'fatman', category: 'Add-ons', name: 'Cheese Slice', price: 125, cost: 65 });
  await Record.create({ outlet: 'fatman', kind: 'accounts', id: '1', u: 1, data: { id: 1, name: 'Foodpanda', u: 1 }, rev: 1 });
  const TILL = 'till-token-for-tests';
  const WAITER = 'waiter-token-for-tests';
  await Device.create({ tokenHash: sha(TILL), role: 'barista', outlet: 'fatman', label: 'Till 1' });
  await Device.create({ tokenHash: sha(WAITER), role: 'waiter', outlet: 'fatman', label: 'Tablet', staffName: 'Bilal', staffId: 'p1' });
  const tillSync = (changes = {}, cursor = 0) => rpc('pos_sync', { token: TILL, cursor, changes });
  const tillOrder = async (posId) => (await tillSync()).rows.filter(([k, d]) => k === 'orders' && d.id === posId).map(([, d]) => d)[0];

  /* ---------------- security ---------------- */
  const order1 = fpOrder({ type: 'own', base: FAKE });
  order1.products[0].remoteCode = String(og._id);

  await step('no token: 401, nothing kept', async () => {
    const r = await plugin('POST', '/order/fatman', order1, null);
    assert.strictEqual(r.status, 401);
    assert.strictEqual(await FoodpandaOrder.countDocuments(), 0);
  });
  await step('token signed with another secret: 401', async () => {
    assert.strictEqual((await plugin('POST', '/order/fatman', order1, middlewareJwt('wrong-secret'))).status, 401);
  });
  await step('right secret but no service: middleware claim: 401', async () => {
    assert.strictEqual((await plugin('POST', '/order/fatman', order1, middlewareJwt(config.foodpanda.pluginSecret, { service: 'other' }))).status, 401);
  });
  await step('IP allow-list refuses other sources', async () => {
    config.foodpanda.allowedIps = ['10.9.9.9'];
    assert.strictEqual((await plugin('POST', '/order/fatman', order1)).status, 401);
    /* through nginx on this machine: the rightmost X-Forwarded-For entry is the caller */
    const viaNginx = await fetch(`${API}/foodpanda/order/someone-else`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${jwt}`, 'X-Forwarded-For': '1.2.3.4, 10.9.9.9' },
      body: JSON.stringify(order1),
    });
    assert.strictEqual(viaNginx.status, 400, 'past the allow-list and the JWT (then: unknown vendor)');
    config.foodpanda.allowedIps = [];
  });
  await step('kill switch off: 500 (Foodpanda retries), nothing kept', async () => {
    config.foodpanda.enabled = false;
    assert.strictEqual((await plugin('POST', '/order/fatman', order1)).status, 500);
    config.foodpanda.enabled = true;
    assert.strictEqual(await FoodpandaOrder.countDocuments(), 0);
  });
  await step('unknown remoteId: 400 with a reason', async () => {
    const r = await plugin('POST', '/order/someone-else', order1);
    assert.strictEqual(r.status, 400);
    assert.strictEqual(r.body.reason, 'MENU_ACCOUNT_SETTINGS');
  });
  await step('not an order: 400', async () => {
    assert.strictEqual((await plugin('POST', '/order/fatman', { token: 'x', products: [] })).status, 400);
  });

  /* ---------------- dispatch ---------------- */
  let remoteOrderId1;
  let posId1;
  await step('dispatch: 200 with remoteOrderId, quickly', async () => {
    const t0 = Date.now();
    const r = await plugin('POST', '/order/fatman', order1);
    assert.strictEqual(r.status, 200);
    assert.ok(Date.now() - t0 < 3000, 'acknowledged within seconds');
    remoteOrderId1 = r.body.remoteResponse.remoteOrderId;
    assert.ok(/^\d{13,16}$/.test(remoteOrderId1));
    posId1 = Number(remoteOrderId1);
  });
  await step('the same order again (a retry): same remoteOrderId, one order', async () => {
    const r = await plugin('POST', '/order/fatman', order1);
    assert.strictEqual(r.body.remoteResponse.remoteOrderId, remoteOrderId1);
    assert.strictEqual(await FoodpandaOrder.countDocuments({ token: order1.token }), 1);
    assert.strictEqual(await Record.countDocuments({ kind: 'orders', id: remoteOrderId1 }), 1);
  });
  await step('raw payload kept, extra unknown fields included', async () => {
    const f = await FoodpandaOrder.findOne({ token: order1.token }).lean();
    assert.deepStrictEqual(f.raw.someFieldFoodpandaAddsLater, { anything: true });
    assert.strictEqual(f.status, 'new');
    assert.strictEqual(f.type, 'own');
  });
  await step('a till sync brings it in as a Foodpanda order, waiting to be accepted', async () => {
    const o = await tillOrder(posId1);
    assert.ok(o, 'order on the till');
    assert.strictEqual(o.channel, 'Foodpanda');
    assert.strictEqual(o.via, 'foodpanda');
    assert.strictEqual(o.acct, 1);
    assert.strictEqual(o.fp.st, 'new');
    assert.strictEqual(o.items[0].n, 'OG Smash Double');
    assert.ok(o.no >= 1);
  });

  /* ---------------- the till cannot overwrite fp ---------------- */
  await step('a till write with a stale fp keeps the server fp and is sent back', async () => {
    const o = await tillOrder(posId1);
    const edited = { ...o, note: `${o.note} (edited)`, fp: { ...o.fp, st: 'accepted' }, u: o.u + 5 };
    const res = await tillSync({ orders: [edited] });
    const back = res.rows.filter(([k, d]) => k === 'orders' && d.id === posId1).map(([, d]) => d)[0];
    assert.ok(back, 'stored copy returned to the till');
    assert.strictEqual(back.fp.st, 'new');
    assert.ok(back.note.endsWith('(edited)'));
    assert.ok(back.u > edited.u, 'a later stamp, so the till takes it');
  });

  /* ---------------- accept, with a 409 retry ---------------- */
  await step('waiter tablets cannot accept', async () => {
    const r = await rpc('pos_fp', { token: WAITER, id: posId1, action: 'accept' });
    assert.strictEqual(r.error, 'role');
  });
  await step('accept: Foodpanda answers 409 WAITING_FOR_ACKNOWLEDGEMENT, it is retried', async () => {
    fake.script.push({ status: 409, body: { code: 'INVALID_ORDER_STATUS', currentState: 'WAITING_FOR_ACKNOWLEDGEMENT' } });
    const r = await rpc('pos_fp', { token: TILL, id: posId1, action: 'accept', minutes: 15 });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.st, 'accepting');
    assert.strictEqual((await tillOrder(posId1)).fp.st, 'accepting');
    await FoodpandaOrder.updateOne({ token: order1.token }, { $set: { 'pending.nextAt': new Date() } });
    await actions.processDue();
    const f = await FoodpandaOrder.findOne({ token: order1.token }).lean();
    assert.strictEqual(f.status, 'accepted');
    assert.strictEqual(f.pending, null);
  });
  await step('what Foodpanda received: order_accepted, ~15 min, our remoteOrderId, our token', async () => {
    const accepts = fake.calls.filter((c) => c.body?.status === 'order_accepted');
    assert.strictEqual(accepts.length, 2);
    const c = accepts[1];
    assert.strictEqual(c.url, `/v2/order/status/${order1.token}`);
    assert.strictEqual(c.auth, 'Bearer tok-1');
    assert.strictEqual(c.body.remoteOrderId, remoteOrderId1);
    const ahead = Date.parse(c.body.acceptanceTime) - Date.now();
    assert.ok(ahead > 13 * 60000 && ahead <= 15 * 60000, `acceptanceTime ${c.body.acceptanceTime}`);
    assert.strictEqual(fake.logins, 1, 'one login, token reused');
  });
  await step('the till sees it accepted; accepting twice is refused', async () => {
    const o = await tillOrder(posId1);
    assert.strictEqual(o.fp.st, 'accepted');
    assert.ok(o.fp.at);
    const again = await rpc('pos_fp', { token: TILL, id: posId1, action: 'accept' });
    assert.strictEqual(again.ok, false);
  });

  /* ---------------- served -> prepared (Foodpanda rider) ---------------- */
  await step('kitchen marks it served: Foodpanda is told the food is prepared', async () => {
    const o = await tillOrder(posId1);
    await tillSync({ orders: [{ ...o, servedAt: Date.now(), servedBy: 'Ahmed', u: o.u + 1 }] });
    for (let i = 0; i < 40 && (await FoodpandaOrder.findOne({ token: order1.token }).lean()).status !== 'prepared'; i += 1) await sleep(50);
    const prepared = fake.calls.filter((c) => c.url === `/v2/orders/${order1.token}/preparation-completed`);
    assert.strictEqual(prepared.length, 1);
    assert.strictEqual(prepared[0].body, null);
    assert.strictEqual((await tillOrder(posId1)).fp.st, 'prepared');
  });
  await step('rider arrives, then picks up: shown on the till', async () => {
    let r = await plugin('PUT', `/remoteId/fatman/remoteOrder/${remoteOrderId1}/posOrderStatus`, { status: 'COURIER_ARRIVED_AT_VENDOR', message: '' });
    assert.strictEqual(r.status, 200);
    assert.strictEqual((await tillOrder(posId1)).fp.rider, 'here');
    r = await plugin('PUT', `/remoteId/fatman/remoteOrder/${remoteOrderId1}/posOrderStatus`, { status: 'ORDER_PICKED_UP', message: '' });
    assert.strictEqual(r.status, 200);
    const o = await tillOrder(posId1);
    assert.strictEqual(o.fp.st, 'picked_up');
    assert.strictEqual(o.fp.rider, undefined);
  });

  /* ---------------- reject ---------------- */
  const order2 = fpOrder({ type: 'vendor', base: FAKE });
  const posId2 = Number((await plugin('POST', '/order/fatman', order2)).body.remoteResponse.remoteOrderId);
  await step('reject needs a reason Foodpanda knows', async () => {
    assert.strictEqual((await rpc('pos_fp', { token: TILL, id: posId2, action: 'reject', reason: 'BORED' })).error, 'reason');
  });
  await step('reject TOO_BUSY: Foodpanda told, order voided on the tills', async () => {
    const r = await rpc('pos_fp', { token: TILL, id: posId2, action: 'reject', reason: 'TOO_BUSY', message: 'Rush hour' });
    assert.strictEqual(r.st, 'rejected');
    const c = fake.calls.filter((x) => x.body?.status === 'order_rejected').pop();
    assert.deepStrictEqual(c.body, { status: 'order_rejected', reason: 'TOO_BUSY', message: 'Rush hour' });
    const v = await Record.findOne({ kind: 'voided', id: String(posId2) }).lean();
    assert.ok(v, 'voided record');
    assert.ok(v.data.reason.includes('TOO_BUSY'));
    assert.strictEqual(v.data.fp.st, 'rejected');
    const o = await Record.findOne({ kind: 'orders', id: String(posId2) }).lean();
    assert.strictEqual(o.data.fp.st, 'rejected', 'the order record says rejected too');
    assert.strictEqual(await tillOrder(posId2), undefined, 'gone from the till');
  });

  /* ---------------- cancelled by Foodpanda ---------------- */
  const order3 = fpOrder({ type: 'pickup', base: FAKE });
  const rid3 = (await plugin('POST', '/order/fatman', order3)).body.remoteResponse.remoteOrderId;
  await step('Foodpanda cancels: voided on the tills; a repeat is harmless', async () => {
    for (let i = 0; i < 2; i += 1) {
      const r = await plugin('PUT', `/remoteId/fatman/remoteOrder/${rid3}/posOrderStatus`, { status: 'ORDER_CANCELLED', message: 'Customer cancelled' });
      assert.strictEqual(r.status, 200);
    }
    assert.strictEqual(await Record.countDocuments({ kind: 'voided', id: rid3 }), 1);
    assert.strictEqual((await FoodpandaOrder.findOne({ token: order3.token }).lean()).status, 'cancelled');
    const again = await rpc('pos_fp', { token: TILL, id: Number(rid3), action: 'accept' });
    assert.strictEqual(again.ok, false, 'a cancelled order cannot be accepted');
  });
  await step('status for an order we do not have: 404', async () => {
    assert.strictEqual((await plugin('PUT', '/remoteId/fatman/remoteOrder/123/posOrderStatus', { status: 'ORDER_CANCELLED' })).status, 404);
  });

  /* ---------------- final failures reach the till ---------------- */
  const order4 = fpOrder({ type: 'own', base: FAKE });
  const posId4 = Number((await plugin('POST', '/order/fatman', order4)).body.remoteResponse.remoteOrderId);
  await step('accept refused for good (400): the till shows why and can try again', async () => {
    fake.script.push({ status: 400, body: { code: 'INVALID_REQUEST', message: 'bad time' } });
    const r = await rpc('pos_fp', { token: TILL, id: posId4, action: 'accept' });
    assert.strictEqual(r.st, 'new');
    const o = await tillOrder(posId4);
    assert.strictEqual(o.fp.st, 'new');
    assert.ok(o.fp.err.includes('HTTP 400'));
  });
  await step('expired token: renewed once on 401, then works', async () => {
    fake.script.push({ status: 401, body: { code: 'POS_ERROR' } });
    const r = await rpc('pos_fp', { token: TILL, id: posId4, action: 'accept' });
    assert.strictEqual(r.st, 'accepted');
    assert.strictEqual(fake.logins, 2);
    assert.strictEqual((await tillOrder(posId4)).fp.err, undefined);
  });
  await step('Foodpanda down (500): retried by the worker until it lands', async () => {
    const order5 = fpOrder({ type: 'pickup', base: FAKE });
    const id5 = Number((await plugin('POST', '/order/fatman', order5)).body.remoteResponse.remoteOrderId);
    fake.script.push({ status: 502, body: {} }, { status: 500, body: {} });
    let r = await rpc('pos_fp', { token: TILL, id: id5, action: 'accept' });
    assert.strictEqual(r.st, 'accepting');
    for (let i = 0; i < 2; i += 1) {
      await FoodpandaOrder.updateOne({ token: order5.token }, { $set: { 'pending.nextAt': new Date() } });
      await actions.processDue();
    }
    r = await FoodpandaOrder.findOne({ token: order5.token }).lean();
    assert.strictEqual(r.status, 'accepted');
  });
  await step('callback URL on a foreign host is never called', async () => {
    const order6 = fpOrder({ type: 'own', base: 'https://evil.example.com' });
    const id6 = Number((await plugin('POST', '/order/fatman', order6)).body.remoteResponse.remoteOrderId);
    const before = fake.calls.length;
    const r = await rpc('pos_fp', { token: TILL, id: id6, action: 'accept' });
    assert.strictEqual(r.st, 'new');
    assert.strictEqual(fake.calls.length, before);
    assert.ok((await tillOrder(id6)).fp.err.includes('refused callback URL'));
  });

  /* ---------------- availability ---------------- */
  await step('vendor availability: 200, older notifications ignored', async () => {
    const Setting = require('../../pos/models/Setting');
    assert.strictEqual((await plugin('PUT', '/remoteId/fatman/availability', { timestamp: '2026-12-11T10:00:00Z', closures: [{ reason: 'TOO_BUSY_KITCHEN', start: '2026-12-11T10:00:00Z', changeable: true }] })).status, 200);
    await plugin('PUT', '/remoteId/fatman/availability', { timestamp: '2026-12-11T09:00:00Z', closures: [] });
    const s = await Setting.findOne({ key: 'fp_availability:fatman' }).lean();
    assert.strictEqual(s.value.closures.length, 1);
    await plugin('PUT', '/remoteId/fatman/availability', { timestamp: '2026-12-11T11:00:00Z', closures: [] });
    assert.strictEqual((await Setting.findOne({ key: 'fp_availability:fatman' }).lean()).value.closures.length, 0);
  });

  /* ---------------- order numbers ---------------- */
  await step('server-made orders take order numbers from the same counter as the tills', async () => {
    /* a voided order keeps its order's id and number, so one number per order id */
    const byId = new Map();
    (await Record.find({ kind: { $in: ['orders', 'voided'] } }).lean()).forEach((r) => byId.set(r.id, r.data.no));
    const nos = [...byId.values()];
    assert.strictEqual(new Set(nos).size, nos.length, 'no number twice');
    assert.strictEqual(nos.length, 6);
    const next = await rpc('pos_order_no', { token: TILL });
    assert.strictEqual(next.no, Math.max(...nos) + 1);
  });

  await new Promise((r) => appServer.close(r));
  await new Promise((r) => fakeServer.close(r));
};

run()
  .then(async () => {
    console.log(`\nfoodpanda flow: ${passed} checks passed`);
  })
  .catch(async (err) => {
    console.error('\nFAILED:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      if (mongoose.connection.readyState === 1) {
        await sleep(300);
        await mongoose.connection.db.dropDatabase();
        await mongoose.disconnect();
      }
    } catch (e) {
      console.error('cleanup:', e.message);
    }
    process.exit(process.exitCode || 0);
  });
