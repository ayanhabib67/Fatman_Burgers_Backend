/**
 * Checks on the words of the Activity page (no database, no external test runner).
 */
const assert = require('assert');
const { describe, KINDS } = require('../tillWords');
const { ruleFor } = require('../record');
const service = require('../activity.service');
const { RECORD_KINDS } = require('../../pos/services/validate.service');
const hrRoutes = require('../../hr/hr.routes');

const names = { stock: new Map([['202', 'Beef mince']]), vendors: new Map([['9', 'Cake shop']]) };
const say = (kind, was, now) => describe(kind, was, now, names);
const burger = { n: 'OG Smash Single', c: 'Burgers', q: 1, p: 1250 };
const order = { id: 1, no: 12, items: [burger], total: 1250, payment: 'Unpaid', discount: 0 };

/* every kind a till may write has words and a filter; 'customers' goes along with orders, 'feed' is never uploaded */
for (const kind of RECORD_KINDS.filter((k) => !['customers', 'feed'].includes(k))) {
  assert.ok(KINDS[kind], `words for ${kind}`);
  assert.ok(service.KINDS.includes(kind), `a filter for ${kind}`);
  for (const was of [null, { id: 1 }]) assert.ok(say(kind, was, { id: 1 }).text, kind);
}

assert.strictEqual(say('orders', null, order).text, 'New order #0012, PKR 1,250, Unpaid');
assert.strictEqual(say('orders', order, { ...order, payment: 'Cash' }).text, 'Took payment for order #0012, PKR 1,250, Cash');
const cut = say('orders', order, { ...order, items: [{ ...burger, q: 2 }], total: 2500, edits: [{ at: 1, why: 'One more' }] });
assert.strictEqual(cut.text, 'Changed order #0012: One more');
assert.deepStrictEqual(cut.details[0], { k: 'Items', from: '1 × OG Smash Single', to: '2 × OG Smash Single' });
assert.ok(say('orders', order, { ...order, discount: 250, discountPct: 20, total: 1000 }).bad, 'a smaller bill is marked');
assert.strictEqual(say('orders', order, { ...order, servedAt: 5 }).text, 'Served order #0012');
assert.ok(say('voided', null, { ...order, reason: 'Wrong items' }).text.endsWith(': Wrong items'));

const oil = { id: 2, name: 'Oil', amount: 600, iso: '2027-01-01' };
assert.deepStrictEqual(say('expenses', oil, { ...oil, amount: 900 }).details, [{ k: 'Amount', from: 'PKR 600', to: 'PKR 900' }]);
assert.deepStrictEqual([say('expenses', oil, { ...oil, deleted: true }).text, say('expenses', oil, { ...oil, deleted: true }).bad], ['Removed expense Oil, PKR 600', true]);
assert.strictEqual(say('moves', null, { id: 3, amount: -5000, adv: 'Ali' }).text, 'Recorded advance to Ali, PKR 5,000');
assert.strictEqual(say('stockmoves', null, { id: 4, s: 202, q: 3.5, kind: 'waste' }).text, 'Recorded waste of Beef mince, 3.5');
assert.strictEqual(say('outs', null, { id: 5, key: 'Burgers|OG Smash Single' }).text, 'Marked OG Smash Single out of stock');

/* no HR route that changes something may go unnoticed */
let routes = 0;
for (const layer of hrRoutes.stack) {
  for (const method of Object.keys(layer.route?.methods || {}).filter((m) => m !== 'get')) {
    const path = layer.route.path.replace(/:[a-z]+/gi, '0123456789abcdef01234567');
    assert.ok(ruleFor(method.toUpperCase(), path), `${method} ${layer.route.path} has no words in activity/record.js`);
    routes += 1;
  }
}
assert.ok(routes > 20);
console.log('activity: all checks passed');
