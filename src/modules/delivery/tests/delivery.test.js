/**
 * Website orders and delivery, over HTTP against the real app and a database of its own (fatman_delivery_test, dropped
 * at the start). Places, fees and hours here are made up for the test.
 *
 *   npm run test:delivery
 */
process.env.WEB_ORDERS_ENABLED = 'true';
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27017/fatman_delivery_test';

const assert = require('assert');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const config = require('../../../config');
const createApp = require('../../../app');
const { seedOutlet } = require('../../pos/services/menu.service');
const { setPin } = require('../../pos/services/auth.service');
const Employee = require('../../hr/models/Employee');
const Record = require('../../pos/models/Record');
const MenuItem = require('../../pos/models/MenuItem');
const WebOrder = require('../models/WebOrder');
const { sweep } = require('../sweep');
const { inHours } = require('../services/setup.service');
const { readArea } = require('../services/geo');
const { mobile } = require('../services/util');

const BRANCH = { lat: 10.01, lng: 20.01 };
const AREA = [[10, 20], [10, 20.03], [10.03, 20.03], [10.03, 20]];
const PIN = { lat: 10.012, lng: 20.013 };

let base = '';
let ip = 1;
const http = async (method, path, body, headers = {}) => {
  const r = await fetch(`${base}/api/v1${path}`, { method, headers: { 'content-type': 'application/json', 'x-real-ip': `10.9.0.${ip}`, ...headers }, body: body && JSON.stringify(body) });
  return { status: r.status, ...(await r.json()) };
};
const rpc = (fn, p) => http('POST', `/rpc/${fn}`, { p });
const idem = () => crypto.randomUUID();
let phoneNo = 1000000;
const person = () => ({ name: 'Test Customer', phone: `0300${(phoneNo += 1)}` });
const burger = (q = 1, more = {}) => ({ key: 'og-smash:single', q, ...more });
const deliveryBody = (cart, expect, more = {}) => ({ idem: idem(), service: 'delivery', method: 'Cash', cart, expect, ...person(), phase: 'p5', street: 'Street 1', house: '12-A', landmark: 'the park', pin: PIN, ...more });
const quoteOf = async (b) => (await http('POST', '/web/quote', b)).quote;
const track = (token) => http('GET', '/web/track', null, { 'x-track-key': token });

const run = async () => {
  /* ---- plain functions ---- */
  assert.strictEqual(mobile('+92 300 1234567'), '03001234567');
  assert.strictEqual(mobile('042 1234567'), '');
  const at = (h, m = 0) => Date.UTC(2026, 0, 10, h - 5, m);
  assert.ok(inHours({ from: '12:00', to: '03:00' }, at(26)));
  assert.ok(!inHours({ from: '12:00', to: '03:00' }, at(27)));
  assert.ok(readArea([[0, 1], [1, 2], [1, 1], [0, 2]]).error, 'an area that crosses itself');
  assert.deepStrictEqual(readArea({ type: 'Polygon', coordinates: [[[20, 10], [21, 10], [21, 11], [20, 10]]] }).area[0], [10, 20], 'GeoJSON is longitude first');

  assert.ok(/test/.test(config.mongoUri), 'only ever a test database');
  await mongoose.connect(config.mongoUri);
  await mongoose.connection.dropDatabase();
  await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
  await seedOutlet('fatman', { force: true });
  await setPin({ outlet: 'fatman', role: 'barista', pin: '1111' });
  /* the owner side signs in with an email: a super admin made for this test */
  await mongoose.connection.collection(Employee.collection.name).insertOne({
    firstName: 'Test', lastName: 'Owner', displayName: 'Test Owner', employeeNumber: 'T-1', hrRole: 'admin', status: 'active',
    workEmail: 'owner@test.local', deletedAt: null, portalPasswordHash: await bcrypt.hash('test-only', 4),
  });
  const server = createApp().listen(0);
  base = `http://127.0.0.1:${server.address().port}`;

  const signIn = async (label) => (await rpc('pos_login', { outlet: 'fatman', role: 'barista', pin: '1111', device: { label } })).token;
  const till = await signIn('Till');
  const till2 = await signIn('Till 2');
  const owner = (await rpc('pos_sign_in', { outlet: 'fatman', email: 'owner@test.local', password: 'test-only', device: { label: 'Office' } })).tokens?.owner;
  assert.ok(till && owner, 'signed in');
  const dlv = (fn, p = {}, token = till) => rpc(`pos_dlv_${fn}`, { token, ...p });
  const inQueue = async (ref) => (await dlv('queue')).orders.find((o) => o.ref === ref);
  const posOrder = async (id) => (await Record.findOne({ kind: 'orders', id: String(id) }).lean())?.data;
  const pushOrder = async (o, kind = 'orders', token = till) => rpc('pos_sync', { token, cursor: 0, changes: { [kind]: [{ ...o, u: Date.now() + 5 }] } });

  /* ---- before setup: closed, and the owner is told what is missing ---- */
  assert.strictEqual((await dlv('queue', {}, 'x'.repeat(40))).error, 'auth');
  assert.strictEqual((await http('GET', '/web/shop')).why, 'off');
  assert.deepStrictEqual((await dlv('queue')).shop.missing.map((m) => m.k), ['hours', 'branch', 'area', 'phases']);
  assert.strictEqual((await dlv('setup', { save: { open: true } })).error, 'not_allowed', 'the counter cannot change the setup');
  assert.strictEqual((await http('POST', '/web/quote', { service: 'pickup', cart: [burger()] })).problems[0].why, 'out', 'unlinked items are not sold');

  const usual = await dlv('link', { usual: true }, owner);
  assert.deepStrictEqual(usual.left, [], 'every website item is on the POS menu');
  assert.strictEqual((await dlv('setup', { save: { phases: { p5: { on: true, fee: -5 } } } }, owner)).error, 'bad_value');
  const saved = await dlv('setup', {
    save: { open: true, branch: BRANCH, area: AREA, radiusKm: 3, hours: { from: '00:00', to: '23:59' }, phases: { p5: { on: true, fee: 150, min: 500 }, p6: { on: true, fee: 200, min: 0 } }, acceptMins: 10 },
  }, owner);
  assert.deepStrictEqual(saved.missing, []);
  assert.strictEqual((await http('GET', '/web/shop')).why, 'offline', 'no till is watching yet');
  await dlv('queue', { watch: true });
  const shop = await http('GET', '/web/shop');
  if (shop.why !== 'hours') assert.ok(shop.open);
  assert.ok(shop.menu['og-smash:single'].ok && !JSON.stringify(shop).includes('cost'));

  /* ---- prices ---- */
  const item = await MenuItem.findOne({ name: 'OG Smash Single' }).lean();
  const patty = await MenuItem.findOne({ name: 'Extra Patty' }).lean();
  const cart = [burger(2, { extras: { patty: 1 }, note: 'no onions' }), { key: 'meal-deal:one', q: 1, choice: 'Masala Fries' }];
  const deal = await MenuItem.findOne({ name: 'Meal Deal' }).lean();
  const q = await quoteOf({ service: 'delivery', cart, phase: 'p5', pin: PIN });
  assert.strictEqual(q.food, (item.price + patty.price) * 2 + deal.price);
  assert.strictEqual(q.tax, Math.round(q.food * 15) / 100);
  assert.strictEqual(q.total, q.food + q.tax + 150);
  const err = async (b) => (await http('POST', '/web/quote', { service: 'delivery', phase: 'p5', pin: PIN, cart, ...b })).error;
  assert.strictEqual(await err({ pin: { lat: 11, lng: 20 } }), 'outside');
  assert.strictEqual(await err({ pin: { lat: 'x', lng: 1 } }), 'pin');
  assert.strictEqual(await err({ phase: 'p8' }), 'phase');
  assert.strictEqual(await err({ method: 'JazzCash' }), 'method');
  assert.strictEqual(await err({ cart: [burger(1.5)] }), 'items');
  assert.strictEqual(await err({ cart: [{ key: 'meal-deal:one', q: 1 }] }), 'items');
  assert.strictEqual(await err({ cart: [{ key: 'water:one', q: 1 }] }), 'min');
  await dlv('setup', { save: { radiusKm: 0.1 } }, owner);
  assert.strictEqual(await err({}), 'far');
  await dlv('setup', { save: { radiusKm: 3 } }, owner);

  /* ---- placing: one order, however it is sent ---- */
  const body = deliveryBody(cart, q.total, { note: 'Ring twice' });
  const twins = await Promise.all([1, 2, 3, 4, 5].map(() => http('POST', '/web/orders', body)));
  assert.strictEqual(new Set(twins.map((t) => t.ref)).size, 1, 'five taps, one order');
  assert.strictEqual(new Set(twins.map((t) => t.token)).size, 1);
  assert.strictEqual(await WebOrder.countDocuments(), 1);
  assert.strictEqual((await http('POST', '/web/orders/find', { idem: body.idem })).ref, twins[0].ref, 'found after a lost answer');
  const { ref, token } = twins[0];
  assert.strictEqual((await http('POST', '/web/orders', deliveryBody(cart, q.total - 1))).error, 'price');
  assert.strictEqual((await http('POST', '/web/orders', deliveryBody(cart, q.total, { pin: null }))).error, 'pin');
  assert.strictEqual((await http('POST', '/web/orders', deliveryBody(cart, q.total, { phone: '123' }))).error, 'phone');
  await MenuItem.updateOne({ _id: item._id }, { $inc: { price: 50 } });
  const dearer = await http('POST', '/web/orders', deliveryBody(cart, q.total));
  assert.strictEqual(dearer.error, 'price');
  assert.strictEqual(dearer.quote.food, q.food + 100);
  await MenuItem.updateOne({ _id: item._id }, { $inc: { price: -50 } });

  /* ---- tracking is private ---- */
  assert.strictEqual((await track('A'.repeat(43))).status, 404);
  assert.strictEqual((await track(ref)).status, 404);
  assert.strictEqual((await track(token)).order.stage, 'placed');

  /* ---- accepted: one POS order, from however many tills ---- */
  const w = await inQueue(ref);
  assert.strictEqual(w.total, q.total);
  const acc = await Promise.all([dlv('accept', { id: w.id }), dlv('accept', { id: w.id }, till2), dlv('accept', { id: w.id }, till2)]);
  assert.ok(acc.every((a) => a.ok));
  assert.strictEqual(new Set(acc.map((a) => a.posId)).size, 1);
  assert.strictEqual(await Record.countDocuments({ kind: 'orders' }), 1);
  const { posId, no } = acc[0];
  let o = await posOrder(posId);
  assert.deepStrictEqual([o.no, o.total, o.fee, o.channel, o.svc, o.payment, o.web.ref], [no, q.total, 150, 'Website', 'Delivery', 'Unpaid', ref]);
  assert.strictEqual(o.items[1].parts.find((p) => p.c === 'Fries').n, 'Masala Fries');
  assert.strictEqual((await http('POST', '/web/track/cancel', null, { 'x-track-key': token })).error, 'too_late');
  assert.strictEqual((await track(token)).order.stage, 'confirmed');

  /* ---- what a till may not do to it ---- */
  const refused = async (o2, kind) => (await pushOrder(o2, kind)).rejected?.length || 0;
  assert.ok(await refused({ ...o, payment: 'Cash' }), 'the rider brings the cash');
  assert.ok(await refused({ ...o, total: o.total - 150, fee: 0 }));
  assert.ok(await refused({ ...o, total: 1 }));
  assert.ok(await refused({ ...o, id: posId + 77, no: 9999 }), 'a till cannot make up a website order');
  assert.strictEqual((await posOrder(posId)).payment, 'Unpaid');

  /* ---- the kitchen ---- */
  await rpc('pos_kitchen_claim', { token: till, key: `k:${posId}`, sig: 'a', lines: [] });
  assert.strictEqual((await track(token)).order.stage, 'preparing');

  /* ---- riders ---- */
  for (const [name, phone] of [['Ali Rider', '03110000001'], ['Bilal Rider', '03110000002']]) assert.ok((await dlv('rider', { name, phone, pin: '482913' }, owner)).ok);
  assert.strictEqual((await dlv('rider', { name: 'Twin', phone: '03110000001', pin: '482913' }, owner)).error, 'phone');
  assert.strictEqual((await dlv('rider', { name: 'X Y', phone: '03110000009', pin: '111111' }, owner)).error, 'pin');
  assert.strictEqual((await dlv('rider', { name: 'X Y', phone: '03110000009', pin: '482913' })).error, 'not_allowed');
  assert.strictEqual((await http('POST', '/rider/login', { phone: '03110000001', pin: '000000' })).error, 'bad_login');
  const loginR = async (phone) => (await http('POST', '/rider/login', { phone, pin: '482913' })).token;
  const ali = await loginR('03110000001');
  const bilal = await loginR('03110000002');
  const rd = (t, path, b) => http(b === undefined ? 'GET' : 'POST', `/rider${path}`, b, { authorization: `Bearer ${t}` });
  assert.strictEqual((await rd('nope', '/me')).status, 401);
  const list = (await dlv('queue')).riders;
  const [aliId, bilalId] = ['Ali Rider', 'Bilal Rider'].map((n) => list.find((r) => r.name === n).id);
  assert.strictEqual((await dlv('assign', { id: w.id, rider: aliId, trip: 0 })).error, 'off_duty');
  await rd(ali, '/duty', { on: true });
  await rd(bilal, '/duty', { on: true });

  /* two dispatchers at once: one wins */
  const race = await Promise.all([dlv('assign', { id: w.id, rider: aliId, trip: 0 }), dlv('assign', { id: w.id, rider: bilalId, trip: 0 }, till2)]);
  assert.deepStrictEqual(race.map((r) => r.ok).sort(), [false, true]);
  const first = race[0].ok ? [ali, bilal] : [bilal, ali];
  let act = (t, action, trip, more = {}) => rd(t, '/act', { id: w.id, trip, action, ...more });
  assert.strictEqual((await act(first[1], 'accept', 1)).error, 'trip_over', 'not their order');
  assert.ok((await act(first[0], 'decline', 1, { why: 'Flat tyre' })).ok);
  let row = await inQueue(ref);
  assert.strictEqual(row.alerts[0].k, 'declined');
  assert.ok((await dlv('assign', { id: w.id, rider: aliId, trip: 1 })).ok);
  assert.ok((await act(ali, 'accept', 2)).ok);
  assert.strictEqual((await act(ali, 'pickup', 2)).error, 'not_ready', 'the kitchen is not done');
  assert.strictEqual((await act(ali, 'start', 2)).error, 'not_now');

  /* served on the till makes it ready; served taken back undoes that */
  o = await posOrder(posId);
  await pushOrder({ ...o, servedAt: Date.now(), servedBy: 'Counter' });
  assert.strictEqual((await track(token)).order.stage, 'ready');
  await pushOrder({ ...o, servedAt: undefined });
  assert.strictEqual((await track(token)).order.stage, 'preparing');
  assert.ok((await dlv('kitchen', { id: w.id, to: 'ready' })).ok);
  assert.ok((await act(ali, 'pickup', 2)).ok);
  assert.ok((await act(ali, 'pickup', 2)).ok, 'a second tap changes nothing');
  o = await posOrder(posId);
  assert.ok(await refused({ ...o, items: [o.items[0]], sub: 1 }), 'the food is with the rider');
  assert.ok(await refused({ ...o, voidedAt: 'x', reason: 'no' }, 'voided'));

  /* handing it to another rider on the way ends the first one's part */
  const fix = (t, trip, seq, more = {}) => rd(t, '/fix', { id: w.id, trip, seq, lat: 10.011, lng: 20.011, acc: 12, age: 0, ...more });
  assert.strictEqual((await fix(ali, 2, 1)).error, 'trip_over', 'no location before the trip starts');
  assert.ok((await act(ali, 'start', 2)).ok);
  assert.ok((await fix(ali, 2, 1)).ok);
  let seen = (await track(token)).order;
  assert.strictEqual(seen.stage, 'on_way');
  assert.deepStrictEqual([seen.rider.name, seen.rider.fix.fresh, seen.rider.fix.lat], ['Ali', true, 10.011]);
  assert.ok(!JSON.stringify(seen).includes('03110000001'));
  assert.strictEqual((await fix(ali, 2, 1)).error, 'old');
  assert.strictEqual((await fix(ali, 2, 5, { age: 60000 })).error, 'stale');
  assert.strictEqual((await fix(ali, 2, 5, { lat: 200 })).error, 'bad_request');
  assert.strictEqual((await fix(bilal, 2, 9)).error, 'trip_over');
  assert.strictEqual((await dlv('assign', { id: w.id, rider: bilalId, trip: 2 })).error, 'handover');
  assert.ok((await dlv('assign', { id: w.id, rider: bilalId, trip: 2, handover: true, why: 'Puncture' })).ok);
  assert.strictEqual((await fix(ali, 2, 9)).error, 'trip_over');
  assert.strictEqual((await act(ali, 'arrive', 2)).error, 'trip_over');
  assert.strictEqual((await rd(ali, '/me')).jobs.length, 0);
  assert.strictEqual((await track(token)).order.rider, null, 'the first rider is not shown any more');

  for (const a of ['accept', 'pickup', 'start']) assert.ok((await act(bilal, a, 3)).ok, a);
  /* one trip on the road at a time */
  const q2 = await quoteOf({ service: 'delivery', cart: [burger()], phase: 'p6', pin: PIN });
  ip += 1;
  const second = await http('POST', '/web/orders', deliveryBody([burger()], q2.total, { phase: 'p6' }));
  const w2 = await inQueue(second.ref);
  await dlv('accept', { id: w2.id });
  await dlv('kitchen', { id: w2.id, to: 'ready' });
  await dlv('assign', { id: w2.id, rider: bilalId, trip: 0 });
  for (const a of ['accept', 'pickup']) await rd(bilal, '/act', { id: w2.id, trip: 1, action: a });
  assert.strictEqual((await rd(bilal, '/act', { id: w2.id, trip: 1, action: 'start' })).error, 'other_trip');
  assert.strictEqual((await rd(bilal, '/duty', { on: false })).error, 'has_jobs');

  /* GPS refused and a long silence are shown to the dispatcher */
  await rd(bilal, '/gps', { id: w.id, trip: 3, state: 'denied' });
  assert.ok((await inQueue(ref)).alerts.some((a) => a.k === 'gps'));
  await fix(bilal, 3, 1);
  assert.ok(!(await inQueue(ref)).alerts.some((a) => a.k === 'gps'));
  await WebOrder.updateOne({ ref }, { $set: { 'fix.at': new Date(Date.now() - 45000) } });
  assert.strictEqual((await track(token)).order.rider.fix.fresh, false);
  await WebOrder.updateOne({ ref }, { $set: { 'fix.at': new Date(Date.now() - 200000) } });
  assert.ok((await inQueue(ref)).alerts.some((a) => a.k === 'gps'));
  await act(bilal, 'issue', 3, { kind: 'no_answer', why: 'Phone off' });
  row = await inQueue(ref);
  assert.ok(row.issue && row.delivery.status === 'on_way', 'an issue does not cancel anything');
  await dlv('resolve', { id: w.id, trip: 3, how: 'carry_on' });

  /* ---- the cash ---- */
  assert.ok((await act(bilal, 'arrive', 3)).ok);
  assert.strictEqual((await act(bilal, 'deliver', 3)).error, 'cash_first');
  const due = Math.round(q.total);
  assert.strictEqual((await act(bilal, 'cash', 3, { amount: due - 1 })).error, 'amount');
  await Promise.all([1, 2, 3].map(() => act(bilal, 'cash', 3, { amount: due })));
  assert.strictEqual((await WebOrder.findOne({ ref })).log.filter((e) => e.what === 'cash_collected').length, 1);
  await act(bilal, 'cash_undo', 3);
  assert.strictEqual((await act(bilal, 'deliver', 3)).error, 'cash_first');
  await act(bilal, 'cash', 3, { amount: due });
  assert.strictEqual((await dlv('cancel', { id: w.id, why: 'x' })).error, 'cash');
  assert.strictEqual((await dlv('cash', { ids: [w.id] })).n, 0, 'not before it is delivered');
  await Promise.all([1, 2, 3].map(() => act(bilal, 'deliver', 3)));
  const end = (await track(token)).order;
  assert.deepStrictEqual([end.stage, end.rider, end.paid], ['delivered', null, true]);
  assert.strictEqual((await WebOrder.findOne({ ref })).fix, null, 'the last place is wiped');
  assert.strictEqual((await WebOrder.findOne({ ref })).log.filter((e) => e.what === 'delivered').length, 1);
  assert.strictEqual((await fix(bilal, 3, 50)).error, 'trip_over');
  assert.strictEqual((await posOrder(posId)).payment, 'Unpaid', 'not in the drawer yet');
  assert.strictEqual((await rd(bilal, '/me')).held.sum, due);
  const handed = await Promise.all([dlv('cash', { ids: [w.id] }), dlv('cash', { ids: [w.id] }, till2)]);
  assert.strictEqual(handed.reduce((s, r) => s + r.n, 0), 1, 'counted once');
  o = await posOrder(posId);
  assert.ok(o.payment === 'Cash' && o.paidIso);
  assert.strictEqual((await rd(bilal, '/me')).held.sum, 0);
  assert.strictEqual(await Record.countDocuments({ kind: 'orders', 'data.web.ref': ref }), 1, 'one sale');

  /* ---- a delivery that fails, and a cancelled one ---- */
  await rd(bilal, '/act', { id: w2.id, trip: 1, action: 'start' });
  assert.ok((await dlv('resolve', { id: w2.id, trip: 1, how: 'failed', why: 'Nobody home' })).ok);
  assert.strictEqual((await track(second.token)).order.stage, 'failed');
  assert.ok((await dlv('assign', { id: w2.id, rider: aliId, trip: 1 })).ok, 'sent again');
  assert.ok((await dlv('cancel', { id: w2.id, why: 'Customer asked' })).ok);
  assert.strictEqual((await rd(ali, '/act', { id: w2.id, trip: 2, action: 'accept' })).error, 'trip_over');
  assert.strictEqual(await Record.countDocuments({ kind: 'voided', 'data.web.ref': second.ref }), 1);
  assert.strictEqual((await track(second.token)).order.reason, 'Customer asked');

  /* ---- rejected, expired, cancelled by the customer ---- */
  ip += 1;
  const pq = await quoteOf({ service: 'pickup', cart: [burger()], method: 'Card' });
  assert.strictEqual(pq.rate, 8);
  const pickup = (more) => http('POST', '/web/orders', { idem: idem(), service: 'pickup', method: 'Card', cart: [burger()], expect: pq.total, ...person(), ...more });
  const a1 = await pickup();
  assert.strictEqual((await dlv('reject', { id: (await inQueue(a1.ref)).id })).error, 'why');
  await dlv('reject', { id: (await inQueue(a1.ref)).id, why: 'Out of buns' });
  assert.deepStrictEqual([(await track(a1.token)).order.stage, (await track(a1.token)).order.reason], ['rejected', 'Out of buns']);
  const a2 = await pickup();
  await WebOrder.updateOne({ ref: a2.ref }, { $set: { acceptBy: new Date(1) } });
  const late = await inQueue(a2.ref);
  await sweep();
  assert.strictEqual((await track(a2.token)).order.stage, 'expired');
  assert.strictEqual((await dlv('accept', { id: late.id })).error, 'expired');
  const a3 = await pickup();
  assert.strictEqual((await http('POST', '/web/track/cancel', null, { 'x-track-key': a3.token })).order.stage, 'cancelled');

  /* ---- a server that stopped between the number and the order picks up where it was ---- */
  const a4 = await pickup();
  const halfId = Date.now() + 500000;
  await WebOrder.updateOne({ ref: a4.ref }, { $set: { pos: { id: halfId, no: 777 } } });
  await Promise.all([sweep(), sweep()]);
  assert.strictEqual((await posOrder(halfId)).no, 777);
  assert.strictEqual((await track(a4.token)).order.stage, 'confirmed');

  /* ---- pickup is paid at the counter like any order; a till's void reaches the customer ---- */
  o = await posOrder(halfId);
  await pushOrder({ ...o, payment: 'Card', paidAt: 'x', paidIso: o.iso, servedAt: Date.now() });
  assert.strictEqual((await track(a4.token)).order.stage, 'delivered');
  const a5 = await pickup();
  const five = await dlv('accept', { id: (await inQueue(a5.ref)).id });
  await pushOrder({ ...(await posOrder(five.posId)), reason: 'Kitchen closed', voidedBy: 'Counter' }, 'voided');
  assert.deepStrictEqual([(await track(a5.token)).order.stage, (await track(a5.token)).order.reason], ['cancelled', 'Kitchen closed']);

  /* ---- prepaid delivery: the rider takes nothing ---- */
  ip += 1;
  const p1 = await http('POST', '/web/orders', deliveryBody(cart, q.total));
  const wp = await inQueue(p1.ref);
  const pre = await dlv('accept', { id: wp.id });
  o = await posOrder(pre.posId);
  assert.ok((await dlv('prepaid', { id: wp.id })).ok);
  assert.strictEqual((await dlv('prepaid', { id: wp.id })).error, 'changed');
  o = await posOrder(pre.posId);
  assert.deepStrictEqual([o.payment, o.total], ['Transfer', q.total]);
  assert.ok(!(await refused({ ...o, servedAt: Date.now() })));
  await dlv('assign', { id: wp.id, rider: aliId, trip: 0 });
  assert.deepStrictEqual((({ prepaid, cash }) => [prepaid, cash])((await rd(ali, '/me')).jobs[0]), [true, 0]);
  for (const a of ['accept', 'pickup', 'start', 'arrive', 'deliver']) assert.ok((await rd(ali, '/act', { id: wp.id, trip: 1, action: a })).ok, a);
  assert.strictEqual((await rd(ali, '/me')).held.sum, 0);

  /* ---- too many open orders from one phone; ordinary orders are as before ---- */
  const same = person();
  for (let i = 0; i < 3; i++) assert.ok((await pickup(same)).ok);
  assert.strictEqual((await pickup(same)).error, 'open_orders');
  const plain = { id: Date.now() + 900000, no: 5000, date: 'x', iso: o.iso, time: 'x', items: [{ n: 'OG Smash Single', c: 'Burgers', p: 100, k: 10, q: 1 }], sub: 100, discount: 0, total: 115, tax: { rate: 15, sale: 100, tax: 15 }, cogs: 10, channel: 'Counter', payment: 'Cash' };
  assert.ok(!(await refused(plain)), 'a dine-in order is taken as before');
  assert.strictEqual((await posOrder(plain.id)).payment, 'Cash');

  /* signing out ends it; the switch closes everything */
  await rd(ali, '/logout', {});
  assert.strictEqual((await rd(ali, '/me')).status, 401);
  config.webOrders = false;
  assert.strictEqual((await http('GET', '/web/shop')).status, 503);
  assert.strictEqual((await dlv('queue')).error, 'off');

  server.close();
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  console.log('Delivery tests passed.');
};

run().then(() => process.exit(0)).catch((e) => {
  console.error(e);
  process.exit(1);
});
