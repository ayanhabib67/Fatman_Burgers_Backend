const { orderTypeOf } = require('./orderType');
const { tradingIso, tillDate, tillTime, shortClock } = require('./time');

/* Turns a Foodpanda order into the record the till itself writes for a Foodpanda order rung by
   hand (public/till/app.js confirmOrder): channel Foodpanda, Unpaid on the Foodpanda account,
   service Delivery, tax at the Cash rate, packaging added to COGS. Pure: everything it needs is
   passed in, so it is tested without a database. The record must pass validate.service.js. */

const cut = (value, max) => String(value == null ? '' : value).trim().slice(0, max);

const money = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
};

const round2 = (n) => (n < 0 ? -1 : 1) * Math.round((Math.abs(n) + 0.00000001) * 100) / 100;

const keyOf = (category, name) => `${String(category || '').trim().toLowerCase()}|${String(name || '').trim().toLowerCase()}`;

/** Lookup tables over the outlet's PosMenuItem rows (lean docs). */
const buildMenuIndex = (rows = []) => {
  const byId = new Map();
  const byKey = new Map();
  const byName = new Map();
  const nameCount = new Map();
  rows.forEach((r) => {
    const item = {
      id: String(r._id),
      category: r.category,
      name: r.name,
      price: money(r.price),
      cost: money(r.cost),
      parts: Array.isArray(r.parts) ? r.parts : null,
    };
    byId.set(item.id, item);
    byKey.set(keyOf(item.category, item.name), item);
    const lower = String(item.name).trim().toLowerCase();
    nameCount.set(lower, (nameCount.get(lower) || 0) + 1);
    byName.set(lower, item);
  });
  /* a name used in two categories is not a safe match on its own */
  nameCount.forEach((count, lower) => {
    if (count > 1) byName.delete(lower);
  });
  return { byId, byKey, byName };
};

/* remoteCode is the POS menu item id (what we give Foodpanda for mapping); then "Category|Name";
   then the name alone when it is unique on the menu */
const findMenuItem = (menu, { remoteCode, category, name }) => {
  if (!menu) return null;
  const code = String(remoteCode || '').trim();
  if (code) {
    if (menu.byId.has(code)) return menu.byId.get(code);
    if (code.includes('|') && menu.byKey.has(code.toLowerCase())) return menu.byKey.get(code.toLowerCase());
  }
  if (category && menu.byKey.has(keyOf(category, name))) return menu.byKey.get(keyOf(category, name));
  const lower = String(name || '').trim().toLowerCase();
  return lower && menu.byName.has(lower) ? menu.byName.get(lower) : null;
};

/* a product's toppings and their children, flat: the till keeps one level of add-ons per line */
const flatToppings = (list, out = [], depth = 0) => {
  if (!Array.isArray(list) || depth > 3) return out;
  list.forEach((t) => {
    if (!t || typeof t !== 'object') return;
    out.push(t);
    flatToppings(t.children, out, depth + 1);
  });
  return out;
};

const lineFor = (product, { menu, priceSource }) => {
  const m = findMenuItem(menu, {
    remoteCode: product.remoteCode,
    category: product.categoryName,
    name: product.name,
  });
  const q = Math.max(1, Math.round(money(product.quantity)) || 1);
  const usePos = priceSource === 'pos' && m;
  const bp = usePos ? m.price : money(product.unitPrice);
  const bk = m ? m.cost : 0;

  let missing = m ? 0 : 1;
  const mods = [];
  flatToppings(product.selectedToppings).forEach((t) => {
    const mt = findMenuItem(menu, { remoteCode: t.remoteCode, category: '', name: t.name });
    if (!mt && money(t.price) > 0) missing += 1;
    const tq = Math.max(1, Math.round(money(t.quantity)) || 1);
    const unitP = priceSource === 'pos' && mt ? mt.price : money(t.price);
    const name = cut(mt ? mt.name : t.name, 40 - (tq > 1 ? 4 : 0));
    if (!name) return;
    mods.push({ n: tq > 1 ? `${name} x${tq}` : name, p: unitP * tq, k: (mt ? mt.cost : 0) * tq });
  });

  const line = {
    n: cut(m ? m.name : product.name, 80) || 'Foodpanda item',
    c: cut(m ? m.category : product.categoryName || 'Foodpanda', 40),
    p: bp,
    k: bk,
    q,
  };
  if (mods.length) {
    const kept = mods.slice(0, 8);
    line.mods = kept;
    line.bp = bp;
    line.bk = bk;
    kept.forEach((x) => {
      line.p += x.p;
      line.k += x.k;
    });
  }
  if (m && Array.isArray(m.parts) && m.parts.length) {
    line.parts = m.parts.slice(0, 8).map((p) => ({ c: cut(p.category, 40), n: cut(p.name, 80), q: Math.max(1, Number(p.qty) || 1) }));
  }
  const note = cut(product.comment, 80);
  if (note) line.note = note;
  /* Foodpanda's id for this product: an item change sent back to them names it */
  const fpid = cut(product.id, 80);
  if (fpid) line.fpid = fpid;
  return { line, missing };
};

/* Discounts as Foodpanda sends them at order level (they already include item-level ones), split
   by who pays: VENDOR is the shop's money (it lowers the sale), PLATFORM and THIRD_PARTY are not.
   A part with no sponsor named is counted as the shop's, and shown as such. */
const discountsOf = (fp) => {
  const list = [];
  let vendor = 0;
  let platform = 0;
  let third = 0;
  (Array.isArray(fp.discounts) ? fp.discounts : []).slice(0, 20).forEach((d) => {
    if (!d || typeof d !== 'object') return;
    const amount = money(d.amount);
    if (!amount) return;
    let v = 0;
    let p = 0;
    let t = 0;
    (Array.isArray(d.sponsorships) ? d.sponsorships : []).forEach((s) => {
      const a = money(s?.amount);
      const who = String(s?.sponsor || '').toUpperCase();
      if (who === 'VENDOR') v += a;
      else if (who === 'PLATFORM') p += a;
      else t += a;
    });
    const unnamed = round2(amount - v - p - t);
    if (unnamed > 0) v += unnamed;
    vendor += v;
    platform += p;
    third += t;
    list.push({ n: cut(d.name || d.type || 'Discount', 40), a: round2(amount), v: round2(v), p: round2(p), t: round2(t) });
  });
  return { list, vendor: round2(vendor), platform: round2(platform), third: round2(third) };
};

const feesOf = (price = {}) => {
  if (Array.isArray(price.deliveryFees) && price.deliveryFees.length) {
    return round2(price.deliveryFees.reduce((s, f) => s + money(f?.value), 0));
  }
  return round2(money(price.deliveryFee));
};

/* our own rider needs the address; Foodpanda sends none for their riders' orders */
const addressOf = (a) => {
  if (!a || typeof a !== 'object') return '';
  const street = [a.number, a.street].map((x) => cut(x, 80)).filter(Boolean).join(' ');
  return cut(
    [a.flatNumber && `Flat ${cut(a.flatNumber, 20)}`, a.floor && `Floor ${cut(a.floor, 20)}`, a.building, street, a.deliveryArea, a.deliveryMainArea, a.city, a.postcode]
      .map((x) => cut(x, 80))
      .filter(Boolean)
      .join(', '),
    200
  );
};

const adjustStepsOf = (fp) => {
  const raw = fp.preparationTimeAdjustmentInformation?.preparationTimeChangeIntervalsInMinutes;
  const steps = (Array.isArray(raw) && raw.length ? raw : [-10, -5, 5, 10])
    .map((m) => Math.round(Number(m)))
    .filter((m) => Number.isFinite(m) && m !== 0 && Math.abs(m) <= 60);
  return [...new Set(steps)].sort((a, b) => a - b).slice(0, 8);
};

const customerShort = (customer) => {
  const first = cut(customer?.firstName, 20);
  const last = cut(customer?.lastName, 20);
  return cut([first, last ? `${last[0]}.` : ''].filter(Boolean).join(' '), 30);
};

/**
 * @param {object} fp        the Foodpanda order (dispatch body)
 * @param {object} ctx       { posId, no, now, menu, accountId, cfg }
 * @returns {{ record: object, missing: number, type: string }}
 */
const buildPosOrder = (fp, { posId, no, now = Date.now(), menu, accountId = null, cfg }) => {
  const type = orderTypeOf(fp);
  const priceSource = cfg.priceSource || 'pos';
  const timeOpts = { timeZone: cfg.timeZone, cutoffHour: cfg.dayCutoffHour };

  let missing = 0;
  const items = [];
  (Array.isArray(fp.products) ? fp.products : []).slice(0, 80).forEach((product) => {
    if (!product || typeof product !== 'object') return;
    const r = lineFor(product, { menu, priceSource });
    missing += r.missing;
    items.push(r.line);
  });

  let sub = 0;
  let cogs = 0;
  items.forEach((it) => {
    sub += it.p * it.q;
    cogs += (it.k + money(cfg.packagingCost)) * it.q;
  });
  sub = round2(sub);
  const rate = money(cfg.taxRate) > 0 ? money(cfg.taxRate) : 0;
  /* as the till's tax.js: tax on the sale before discount, then the discount comes off */
  const taxAmt = rate ? round2((sub * rate) / 100) : 0;
  const disc = discountsOf(fp);
  const discount = Math.min(sub, disc.vendor);

  const code = cut(fp.code, 40);
  const noteBits = [`Foodpanda ${code || cut(fp.shortCode, 20)}`];
  if (type === 'pickup') noteBits.push('CUSTOMER PICKUP');
  if (type === 'vendor') noteBits.push('OUR RIDER');
  if (fp.preOrder) {
    const at = type === 'pickup' ? fp.pickup?.pickupTime : fp.delivery?.riderPickupTime || fp.delivery?.expectedDeliveryTime;
    noteBits.push(`PRE-ORDER ${shortClock(at, timeOpts)}`.trim());
  }
  if (missing) noteBits.push(`CHECK ${missing} ITEM${missing > 1 ? 'S' : ''}: NOT ON POS MENU`);
  const comment = cut(fp.comments?.customerComment, 120);
  if (comment) noteBits.push(comment);

  const record = {
    id: posId,
    no,
    date: tillDate(now, timeOpts),
    iso: tradingIso(now, timeOpts),
    time: tillTime(now, timeOpts),
    items,
    sub,
    discount,
    discountPct: 0,
    total: round2(sub - discount + taxAmt),
    cogs: round2(cogs),
    channel: 'Foodpanda',
    payment: 'Unpaid',
    payBy: 'Cash',
    customer: cut(cfg.accountName || 'Foodpanda', 60),
    svc: type === 'pickup' ? 'Takeaway' : 'Delivery',
    via: 'foodpanda',
    by: 'Foodpanda',
    note: cut(noteBits.join(' · '), 160),
    u: now,
    fp: {
      t: cut(fp.token, 80),
      code,
      sc: cut(fp.shortCode, 20),
      type,
      st: 'new',
      exp: cut(fp.expiryDate, 40),
      ra: cut(fp.delivery?.riderPickupTime, 40),
      pu: cut(fp.pickup?.pickupTime, 40),
      pre: !!fp.preOrder,
      test: !!fp.test,
      miss: missing,
      cn: customerShort(fp.customer),
      gt: money(fp.price?.grandTotal),
    },
  };
  /* Foodpanda's own figures, shown beside ours so the amounts can be checked */
  const f = record.fp;
  const price = fp.price || {};
  if (price.totalNet != null && price.totalNet !== '') f.tn = money(price.totalNet);
  if (price.vatTotal != null && price.vatTotal !== '') f.vt = money(price.vatTotal);
  const fee = feesOf(price);
  if (fee) f.fee = fee;
  if (money(price.collectFromCustomer)) f.cfc = money(price.collectFromCustomer);
  if (money(price.payRestaurant)) f.pr = money(price.payRestaurant);
  if (disc.list.length) {
    f.disc = disc.list;
    f.dv = disc.vendor;
    f.dp = disc.platform;
    if (disc.third) f.d3 = disc.third;
  }
  /* what the rider and the receipt need */
  const pt = cut(fp.payment?.type, 40);
  if (pt) f.pt = pt;
  const ps = cut(fp.payment?.status, 20);
  if (ps) f.ps = ps;
  const ph = cut(fp.customer?.mobilePhone, 30);
  if (ph) f.ph = ph;
  const cc = cut(fp.comments?.customerComment, 300);
  if (cc) f.cc = cc;
  const di = cut(fp.delivery?.address?.deliveryInstructions, 200);
  if (di) f.di = di;
  if (type === 'vendor') {
    const ad = addressOf(fp.delivery?.address);
    if (ad) f.ad = ad;
  }
  /* what the till may offer: moving the rider's time (Foodpanda riders only), changing items */
  if (type === 'own' && fp.callbackUrls?.orderPreparationTimeAdjustmentUrl) f.adj = adjustStepsOf(fp);
  if (fp.callbackUrls?.orderProductModificationUrl) f.mo = 1;
  if (rate) record.tax = { rate, sale: sub, tax: taxAmt };
  if (accountId != null) record.acct = accountId;

  return { record, missing, type };
};

module.exports = { buildPosOrder, buildMenuIndex, findMenuItem, discountsOf, addressOf, adjustStepsOf, round2 };
