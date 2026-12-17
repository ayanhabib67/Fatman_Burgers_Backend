/* Foodpanda integration: pure checks, no database. Run: npm run test:foodpanda:lib */
process.env.NODE_ENV = 'test';

const assert = require('assert');
const { verifyHmacJwt, bearerToken } = require('../lib/jwt');
const { orderTypeOf, acceptanceTimeFor } = require('../lib/orderType');
const { tradingIso, tillDate } = require('../lib/time');
const { buildPosOrder, buildMenuIndex, discountsOf, addressOf, adjustStepsOf } = require('../lib/mapper');
const { isValidRecord } = require('../../pos/services/validate.service');
const { keepServerFields } = require('../../pos/services/apply.service');
const { middlewareJwt, fpOrder } = require('./fixtures');
const { clientIp } = require('../middleware/pluginAuth');

let passed = 0;
const check = (name, fn) => {
  fn();
  passed += 1;
  console.log(`  ok  ${name}`);
};

/* --- JWT --- */
const DOC_TOKEN =
  'eyJ0eXAiOiJKV1QiLCJhbGciOiJIUzUxMiJ9.eyJzZXJ2aWNlIjoibWlkZGxld2FyZSJ9.VKb-yT2Zz2e4j7R5ssXzU0Mj5MrQ7yxP1H1YRPFmlVANhOYwadSk-5GepYUBz19KASD0QjwLTWtOKLR63Y_R9g';

check("Foodpanda's documented example token verifies with secret 123", () => {
  const r = verifyHmacJwt(DOC_TOKEN, '123');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.payload.service, 'middleware');
});
check('wrong secret is refused', () => assert.strictEqual(verifyHmacJwt(DOC_TOKEN, '124').error, 'signature'));
check('no secret configured is refused', () => assert.strictEqual(verifyHmacJwt(DOC_TOKEN, '').ok, false));
check('alg none is refused', () => {
  const t = `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from('{"service":"middleware"}').toString('base64url')}.`;
  assert.strictEqual(verifyHmacJwt(t, '123').ok, false);
});
check('a changed payload is refused', () => {
  const p = DOC_TOKEN.split('.');
  p[1] = Buffer.from('{"service":"middlewarx"}').toString('base64url');
  assert.strictEqual(verifyHmacJwt(p.join('.'), '123').error, 'signature');
});
check('an expired token is refused, a valid exp passes', () => {
  const now = Date.now();
  assert.strictEqual(verifyHmacJwt(middlewareJwt('s', { service: 'middleware', exp: Math.floor(now / 1000) - 3600 }), 's').error, 'expired');
  assert.strictEqual(verifyHmacJwt(middlewareJwt('s', { service: 'middleware', exp: Math.floor(now / 1000) + 3600 }), 's').ok, true);
});
check('garbage is refused without throwing', () => {
  ['', 'a.b', 'a.b.c', '!!.??.**', null, 42].forEach((t) => assert.strictEqual(verifyHmacJwt(t, '123').ok, false));
});
check('bearer header is parsed', () => {
  assert.strictEqual(bearerToken('Bearer abc.def.ghi'), 'abc.def.ghi');
  assert.strictEqual(bearerToken('Basic xyz'), '');
});

/* --- order type and acceptance time --- */
check('order types follow the plugin API rules', () => {
  assert.strictEqual(orderTypeOf(fpOrder({ type: 'own' })), 'own');
  assert.strictEqual(orderTypeOf(fpOrder({ type: 'vendor' })), 'vendor');
  assert.strictEqual(orderTypeOf(fpOrder({ type: 'pickup' })), 'pickup');
  assert.strictEqual(orderTypeOf({ expeditionType: 'teleport' }), 'unknown');
});
check('acceptanceTime: minutes from the till, never under 3 minutes ahead', () => {
  const now = Date.parse('2026-12-11T10:00:00.000Z');
  const o = fpOrder({ type: 'own', now });
  assert.strictEqual(acceptanceTimeFor(o, { now, minutes: 15 }), '2026-12-11T10:15:00.000Z');
  assert.strictEqual(acceptanceTimeFor(o, { now, minutes: 1 }), '2026-12-11T10:03:00.000Z');
  assert.strictEqual(acceptanceTimeFor(o, { now }), o.delivery.riderPickupTime);
  assert.strictEqual(acceptanceTimeFor({ expeditionType: 'x' }, { now, defaultMinutes: 20 }), '2026-12-11T10:20:00.000Z');
});

/* --- trading day (till: before 4 am counts as the day before), in Karachi time --- */
const T = { timeZone: 'Asia/Karachi', cutoffHour: 4 };
check('3:30 am Karachi is the previous trading day', () => assert.strictEqual(tradingIso(Date.parse('2026-12-11T22:30:00Z'), T), '2026-12-11'));
check('4:30 am Karachi is the new trading day', () => assert.strictEqual(tradingIso(Date.parse('2026-12-11T23:30:00Z'), T), '2026-12-12'));
check('legacy date field matches the trading day', () => assert.strictEqual(tillDate(Date.parse('2026-12-11T22:30:00Z'), T), '12/11/2026'));

/* --- mapping a Foodpanda order to the till's record --- */
const MENU_ROWS = [
  { _id: 'm1', category: 'Burgers', name: 'OG Smash Double', price: 1649, cost: 829 },
  { _id: 'm2', category: 'Add-ons', name: 'Cheese Slice', price: 125, cost: 65 },
  { _id: 'm3', category: 'Deals', name: 'Meal Deal', price: 2999, cost: 1378, parts: [{ category: 'Burgers', name: 'Oklahoma Smash Single', qty: 2 }] },
];
const CFG = { priceSource: 'pos', taxRate: 15, packagingCost: 15, accountName: 'Foodpanda', timeZone: 'Asia/Karachi', dayCutoffHour: 4 };
const now = Date.parse('2026-12-11T15:00:00Z');
const built = buildPosOrder(fpOrder({ type: 'own', now }), { posId: now, no: 77, now, menu: buildMenuIndex(MENU_ROWS), accountId: 1, cfg: CFG });
const rec = built.record;

check('the record passes the server validation the tills go through', () => assert.strictEqual(isValidRecord('orders', rec), true));
check('it looks like a hand-rung Foodpanda order', () => {
  assert.strictEqual(rec.channel, 'Foodpanda');
  assert.strictEqual(rec.payment, 'Unpaid');
  assert.strictEqual(rec.payBy, 'Cash');
  assert.strictEqual(rec.customer, 'Foodpanda');
  assert.strictEqual(rec.acct, 1);
  assert.strictEqual(rec.svc, 'Delivery');
  assert.strictEqual(rec.via, 'foodpanda');
  assert.strictEqual(rec.no, 77);
  assert.strictEqual(rec.iso, '2026-12-11');
});
check('mapped line uses POS prices; known add-on is a priced mod', () => {
  const burger = rec.items[0];
  assert.strictEqual(burger.n, 'OG Smash Double');
  assert.strictEqual(burger.q, 2);
  assert.strictEqual(burger.bp, 1649);
  assert.deepStrictEqual(burger.mods[0], { n: 'Cheese Slice', p: 125, k: 65 });
  assert.deepStrictEqual(burger.mods[1], { n: 'Gold Sauce', p: 50, k: 0 });
  assert.strictEqual(burger.p, 1649 + 125 + 50);
  assert.strictEqual(burger.k, 829 + 65);
  assert.strictEqual(burger.note, 'No onions');
});
check('unknown item is kept at the Foodpanda price and flagged', () => {
  const drink = rec.items[1];
  assert.strictEqual(drink.n, 'Mint Margarita');
  assert.strictEqual(drink.p, 350);
  assert.strictEqual(drink.k, 0);
  assert.strictEqual(built.missing, 2); /* the drink and the Gold Sauce topping */
  assert.ok(rec.note.includes('CHECK 2 ITEMS'));
});
check('totals: 15% tax like the till Cash rate, packaging in COGS', () => {
  const sub = (1649 + 125 + 50) * 2 + 350;
  assert.strictEqual(rec.sub, sub);
  assert.deepStrictEqual(rec.tax, { rate: 15, sale: sub, tax: Math.round(sub * 15) / 100 });
  assert.strictEqual(rec.total, sub + Math.round(sub * 15) / 100);
  assert.strictEqual(rec.cogs, (829 + 65 + 15) * 2 + (0 + 15) * 1);
});
check('fp carries what the tills need', () => {
  assert.strictEqual(rec.fp.st, 'new');
  assert.strictEqual(rec.fp.type, 'own');
  assert.strictEqual(rec.fp.cn, 'Ali K.');
  assert.ok(rec.fp.t && rec.fp.exp && rec.fp.ra);
  assert.ok(rec.note.startsWith('Foodpanda n0s1-'));
});
check('remoteCode = POS menu id maps; a deal brings its parts', () => {
  const o = fpOrder({ now, products: [{ categoryName: 'X', name: 'Something else', quantity: '1', remoteCode: 'm3', unitPrice: '1', selectedToppings: [] }] });
  const r = buildPosOrder(o, { posId: now, no: 1, now, menu: buildMenuIndex(MENU_ROWS), cfg: CFG }).record;
  assert.strictEqual(r.items[0].n, 'Meal Deal');
  assert.strictEqual(r.items[0].p, 2999);
  assert.deepStrictEqual(r.items[0].parts, [{ c: 'Burgers', n: 'Oklahoma Smash Single', q: 2 }]);
  assert.strictEqual(isValidRecord('orders', r), true);
});
check("priceSource 'foodpanda' uses Foodpanda's prices, tax 0 leaves no tax", () => {
  const r = buildPosOrder(fpOrder({ now }), { posId: now, no: 1, now, menu: buildMenuIndex(MENU_ROWS), cfg: { ...CFG, priceSource: 'foodpanda', taxRate: 0 } }).record;
  assert.strictEqual(r.items[0].bp, 1649);
  assert.strictEqual(r.tax, undefined);
  assert.strictEqual(r.total, r.sub);
});
check('pickup order: Takeaway and noted', () => {
  const r = buildPosOrder(fpOrder({ type: 'pickup', now }), { posId: now, no: 1, now, menu: buildMenuIndex(MENU_ROWS), cfg: CFG }).record;
  assert.strictEqual(r.svc, 'Takeaway');
  assert.ok(r.note.includes('CUSTOMER PICKUP'));
});
check('long names and odd quantities stay inside the till limits', () => {
  const o = fpOrder({ now, products: [{ categoryName: 'C'.repeat(90), name: 'N'.repeat(200), quantity: 'abc', unitPrice: 'x', selectedToppings: 'nope', comment: 'c'.repeat(300) }] });
  const r = buildPosOrder(o, { posId: now, no: 1, now, menu: buildMenuIndex([]), cfg: CFG }).record;
  assert.strictEqual(r.items[0].q, 1);
  assert.strictEqual(r.items[0].n.length, 80);
  assert.strictEqual(r.items[0].c.length, 40);
  assert.strictEqual(isValidRecord('orders', r), true);
});

/* --- the till cannot overwrite the server's fp --- */
check('a device write keeps the stored fp', () => {
  const current = { data: { fp: { st: 'accepted' } } };
  const r = keepServerFields('orders', { id: 1, fp: { st: 'new' } }, current, 'barista');
  assert.strictEqual(r.changed, true);
  assert.deepStrictEqual(r.raw.fp, { st: 'accepted' });
});
check('a device cannot add an fp to its own order', () => {
  const r = keepServerFields('orders', { id: 1, fp: { st: 'accepted' } }, null, 'barista');
  assert.strictEqual(r.changed, true);
  assert.strictEqual('fp' in r.raw, false);
});
check('the integration writes fp freely; same fp is no change', () => {
  assert.strictEqual(keepServerFields('orders', { fp: { st: 'x' } }, { data: { fp: { st: 'y' } } }, 'integration').changed, false);
  assert.strictEqual(keepServerFields('orders', { fp: { st: 'y' } }, { data: { fp: { st: 'y' } } }, 'barista').changed, false);
  assert.strictEqual(keepServerFields('expenses', { fp: 1 }, null, 'barista').changed, false);
});

/* --- the caller's address for the IP allow-list --- */
const reqFrom = (peer, xff) => ({ socket: { remoteAddress: peer }, headers: xff ? { 'x-forwarded-for': xff } : {} });
check('allow-list address: a direct caller cannot pick its own with X-Forwarded-For', () => {
  assert.strictEqual(clientIp(reqFrom('::ffff:203.0.113.7', '3.0.217.166')), '203.0.113.7');
  assert.strictEqual(clientIp(reqFrom('203.0.113.7')), '203.0.113.7');
});
check('allow-list address: through local nginx only the rightmost entry counts', () => {
  assert.strictEqual(clientIp(reqFrom('127.0.0.1', '3.0.217.166')), '3.0.217.166');
  assert.strictEqual(clientIp(reqFrom('::ffff:127.0.0.1', '3.0.217.166, 203.0.113.7')), '203.0.113.7');
  assert.strictEqual(clientIp(reqFrom('::1', ' 1.1.1.1 ,  3.1.56.76 ')), '3.1.56.76');
  assert.strictEqual(clientIp(reqFrom('127.0.0.1')), '127.0.0.1');
});

/* --- UAT additions (Dec 2026) --- */
const config = require('../../../config');
const { outletFor, remoteIdFor } = require('../lib/vendors');
const { tokenMatches } = require('../services/sweep.service');

check('FOODPANDA_OUTLETS pairs: POS123 feeds fatman_uat; a bare name is both', () => {
  const saved = config.foodpanda.vendors;
  config.foodpanda.vendors = [{ remoteId: 'POS123', outlet: 'fatman_uat' }, { remoteId: 'fatman', outlet: 'fatman' }];
  assert.strictEqual(outletFor('POS123'), 'fatman_uat');
  assert.strictEqual(outletFor('pos123'), 'fatman_uat');
  assert.strictEqual(outletFor('fatman'), 'fatman');
  assert.strictEqual(outletFor('POS999'), null);
  assert.strictEqual(outletFor(''), null);
  assert.strictEqual(remoteIdFor('fatman_uat'), 'POS123');
  config.foodpanda.vendors = saved;
});
check('discounts split by sponsor; an unnamed part counts as the shop\'s', () => {
  const d = discountsOf({
    discounts: [
      { name: 'First Order', amount: '4.50', sponsorships: [{ sponsor: 'PLATFORM', amount: '1.50' }, { sponsor: 'VENDOR', amount: '1.50' }, { sponsor: 'THIRD_PARTY', amount: '1.50' }] },
      { name: 'Online Payment', amount: '1.00', sponsorships: [{ sponsor: 'PLATFORM', amount: '1.00' }] },
      { name: 'Burger Hour', amount: '1.00', sponsorships: [{ sponsor: 'VENDOR', amount: '1.00' }] },
      { name: 'Old style', amount: '10' },
      { name: 'zero', amount: '0' },
    ],
  });
  assert.strictEqual(d.list.length, 4);
  assert.strictEqual(d.vendor, 12.5);
  assert.strictEqual(d.platform, 2.5);
  assert.strictEqual(d.third, 1.5);
  assert.deepStrictEqual(discountsOf({}), { list: [], vendor: 0, platform: 0, third: 0 });
});
check('a discount lowers the till total the way tax.js works it (tax on the sale, then the discount off)', () => {
  const menu = buildMenuIndex([]);
  const order = fpOrder({ type: 'pickup', discounts: [{ name: 'Deal', amount: '100', sponsorships: [{ sponsor: 'VENDOR', amount: '100' }] }] });
  const { record } = buildPosOrder(order, { posId: 1, no: 1, now: Date.now(), menu, cfg: { ...config.foodpanda, priceSource: 'foodpanda', taxRate: 15 } });
  assert.strictEqual(record.discount, 100);
  const sale = record.sub;
  assert.strictEqual(record.total, Math.round((sale - 100 + sale * 0.15) * 100) / 100);
  assert.deepStrictEqual(record.tax, { rate: 15, sale, tax: Math.round(sale * 15) / 100 });
  assert.ok(isValidRecord('orders', record));
});
check('a discount bigger than the sale stops at the sale', () => {
  const order = fpOrder({ type: 'pickup', discounts: [{ name: 'Huge', amount: '99999', sponsorships: [{ sponsor: 'VENDOR', amount: '99999' }] }] });
  const { record } = buildPosOrder(order, { posId: 1, no: 1, menu: buildMenuIndex([]), cfg: { ...config.foodpanda, taxRate: 0 } });
  assert.strictEqual(record.discount, record.sub);
  assert.strictEqual(record.total, 0);
});
check('our rider gets the address; Foodpanda rider orders get none', () => {
  assert.strictEqual(addressOf({ flatNumber: '4B', building: 'Plaza 7', number: '12', street: 'Khayaban-e-Ittehad', city: 'Karachi' }), 'Flat 4B, Plaza 7, 12 Khayaban-e-Ittehad, Karachi');
  assert.strictEqual(addressOf(null), '');
  const own = buildPosOrder(fpOrder({ type: 'own' }), { posId: 1, no: 1, menu: buildMenuIndex([]), cfg: config.foodpanda }).record;
  assert.strictEqual(own.fp.ad, undefined);
  assert.deepStrictEqual(own.fp.adj, [-10, -5, 5, 10]);
  assert.strictEqual(own.fp.mo, 1);
});
check('rider-time steps come from Foodpanda, cleaned; the usual four when none are sent', () => {
  assert.deepStrictEqual(adjustStepsOf({ preparationTimeAdjustmentInformation: { preparationTimeChangeIntervalsInMinutes: [10, '-5', 0, 5, 'x', 5, 999] } }), [-5, 5, 10]);
  assert.deepStrictEqual(adjustStepsOf({}), [-10, -5, 5, 10]);
});
check("Foodpanda's cancelled list: a full token or its last part matches, nothing short or different", () => {
  const token = '229385-_-oma_ef801c36-bab0-424b-ad2c-e396a2a16b23';
  assert.ok(tokenMatches(token, token));
  assert.ok(tokenMatches(token, 'oma_ef801c36-bab0-424b-ad2c-e396a2a16b23'));
  assert.ok(tokenMatches(token, 'ef801c36-bab0-424b-ad2c-e396a2a16b23'));
  assert.ok(!tokenMatches(token, 'b23'));
  assert.ok(!tokenMatches(token, 'oma_00000000-bab0-424b-ad2c-e396a2a16b23'));
  assert.ok(!tokenMatches('', 'oma_ef801c36'));
});

console.log(`\nfoodpanda lib: ${passed} checks passed`);
