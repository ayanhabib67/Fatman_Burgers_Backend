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

const fpOrder = ({ type = 'own', base = 'http://127.0.0.1:1', token = crypto.randomUUID(), now = Date.now(), products, discounts = [], expiresInMs = 10 * 60000 } = {}) => {
  const delivery =
    type === 'pickup'
      ? null
      : {
          address:
            type === 'vendor'
              ? { postcode: '54000', city: 'Lahore', street: 'Main Blvd', number: '1', building: 'Plaza 7', deliveryInstructions: 'Ring twice, no cutlery' }
              : null,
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
    discounts,
    expeditionType: type === 'pickup' ? 'pickup' : 'delivery',
    expiryDate: iso(now + expiresInMs),
    extraParameters: {},
    localInfo: { countryCode: 'PK', currencySymbol: 'Rs.', platform: 'Foodpanda', platformKey: 'FP_PK' },
    payment: { status: 'paid', type: 'Online payment' },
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
    preparationTimeAdjustmentInformation:
      type === 'own'
        ? { minPickUpTimestamp: iso(now + 5 * 60000), maxPickUpTimestamp: iso(now + 60 * 60000), preparationTimeChangeIntervalsInMinutes: [-10, -5, 5, 10] }
        : undefined,
    callbackUrls: {
      orderAcceptedUrl: `${base}/v2/order/status/${token}`,
      orderRejectedUrl: `${base}/v2/order/status/${token}`,
      orderPickedUpUrl: `${base}/v2/order/status/${token}`,
      orderPreparedUrl: `${base}/v2/orders/${token}/preparation-completed`,
      orderProductModificationUrl: `${base}/v2/order/${token}/modifications/product`,
      ...(type === 'own' ? { orderPreparationTimeAdjustmentUrl: `${base}/v2/orders/${token}/adjust-preparation-time` } : {}),
    },
    someFieldFoodpandaAddsLater: { anything: true },
  };
};

module.exports = { middlewareJwt, fpOrder };
