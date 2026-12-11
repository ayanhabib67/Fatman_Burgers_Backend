/* A Foodpanda dispatch body shaped like their documented genericOrderExample
   (apidocs/genericOrderExample.yaml), with the order type and callback URLs chosen per test. */

const crypto = require('crypto');

const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');

/** A middleware JWT as Foodpanda sends it: HS512, { service: 'middleware' }. */
const middlewareJwt = (secret, payload = { service: 'middleware' }, header = { typ: 'JWT', alg: 'HS512' }) => {
  const head = `${b64url(header)}.${b64url(payload)}`;
  const sig = crypto.createHmac('sha512', secret).update(head).digest('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  return `${head}.${sig}`;
};

const iso = (ms) => new Date(ms).toISOString();

const fpOrder = ({ type = 'own', base = 'http://127.0.0.1:1', token = crypto.randomUUID(), now = Date.now(), products } = {}) => {
  const delivery =
    type === 'pickup'
      ? null
      : {
          address: type === 'vendor' ? { postcode: '54000', city: 'Lahore', street: 'Main Blvd', number: '1' } : null,
          expectedDeliveryTime: iso(now + 50 * 60000),
          expressDelivery: false,
          riderPickupTime: type === 'own' ? iso(now + 25 * 60000) : null,
        };
  return {
    token,
    code: `n0s1-${token.slice(0, 4)}`,
    shortCode: '42',
    comments: { customerComment: 'Please hurry, I am hungry' },
    createdAt: iso(now),
    customer: { email: 'x', firstName: 'Ali', lastName: 'Khan', mobilePhone: '+92 300 0000000', flags: [] },
    delivery,
    discounts: [],
    expeditionType: type === 'pickup' ? 'pickup' : 'delivery',
    expiryDate: iso(now + 10 * 60000),
    extraParameters: {},
    localInfo: { countryCode: 'PK', currencySymbol: 'Rs.', platform: 'Foodpanda', platformKey: 'FP_PK' },
    payment: { status: 'paid', type: 'paid' },
    test: true,
    preOrder: false,
    pickup: type === 'pickup' ? { pickupTime: iso(now + 20 * 60000) } : null,
    platformRestaurant: { id: 'abcd' },
    price: { deliveryFees: [], grandTotal: '2900.00', payRestaurant: '2900.00', totalNet: '2500', vatTotal: '400' },
    products: products || [
      {
        categoryName: 'Burgers',
        name: 'OG Smash Double',
        paidPrice: '1799.00',
        quantity: '2',
        remoteCode: null,
        selectedToppings: [
          { children: [], name: 'Cheese Slice', price: '125.00', quantity: 1, id: 'T1', remoteCode: null, type: 'EXTRA' },
          { children: [], name: 'Gold Sauce', price: '50.00', quantity: 1, id: 'T2', remoteCode: null, type: 'EXTRA' },
        ],
        unitPrice: '1649.00',
        comment: 'No onions',
        id: 'P1',
        variation: { name: 'OG Smash Double' },
      },
      {
        categoryName: 'Drinks',
        name: 'Mint Margarita',
        paidPrice: '350.00',
        quantity: '1',
        remoteCode: 'UNKNOWN-CODE',
        selectedToppings: [],
        unitPrice: '350.00',
        comment: null,
        id: 'P2',
        variation: { name: 'Mint Margarita' },
      },
    ],
    corporateTaxId: '',
    vouchers: [],
    callbackUrls: {
      orderAcceptedUrl: `${base}/v2/order/status/${token}`,
      orderRejectedUrl: `${base}/v2/order/status/${token}`,
      orderPickedUpUrl: `${base}/v2/order/status/${token}`,
      orderPreparedUrl: `${base}/v2/orders/${token}/preparation-completed`,
    },
    someFieldFoodpandaAddsLater: { anything: true },
  };
};

module.exports = { middlewareJwt, fpOrder };
