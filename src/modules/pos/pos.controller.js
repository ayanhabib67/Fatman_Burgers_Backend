const asyncHandler = require('../../shared/utils/asyncHandler');
const authService = require('./services/auth.service');
const syncService = require('./services/sync.service');
const historyService = require('./services/history.service');
const dealsService = require('./services/deals.service');
const waitersService = require('./services/waiters.service');
const kitchenService = require('./services/kitchen.service');
const menuService = require('./services/menu.service');
const uploadService = require('./services/upload.service');
const gasService = require('./services/gas.service');
const reviewService = require('./services/review.service');
const dispatchService = require('../delivery/services/dispatch.service');
const reportService = require('./services/report.service');
const { watchTill, tillDid } = require('../activity/record');
const vendorService = require('./services/vendor.service');
const spendingService = require('./services/spending.service');

const payload = (req) => {
  if (req.body && Object.prototype.hasOwnProperty.call(req.body, 'p')) {
    return req.body.p;
  }
  return req.body || {};
};

/* the caller's address: nginx puts the real one in X-Real-IP (a caller can write its own X-Forwarded-For) */
const callerIp = (req) => req.get('x-real-ip') || req.socket.remoteAddress || '';

const rpcOk = (res, data) => res.status(200).json(data);

const getCustomerMenu = asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'public, max-age=60');
  return rpcOk(res, { ok: true, items: await menuService.customerMenu() });
});

/* The menu and the photo store had no login until 22 Dec 2026: anyone could change prices or upload. */
const deviceFor = async (p) => authService.findActiveDevice(p?.token);
const refuse = (res, status, error, message) => res.status(status).json({ ok: false, error, message });

/*
 * The till's menu holds what each item costs to make, so only a signed-in till gets it: rpc pos_menu with its
 * token (23 Dec 2026). GET /menu gave it to anyone. It is refused rather than sent without the costs: a till
 * page opened before the change keeps the menu it already has, where a missing cost would have been saved in
 * its orders as 0. Customers read /menu/table.
 */
const getMenu = asyncHandler(async (req, res) => refuse(res, 401, 'auth', 'Sign in on the till first'));

const tillMenu = async (p) => {
  const device = await deviceFor(p);
  if (!device) return { ok: false, error: 'auth' };
  return {
    ok: true,
    ...(await menuService.listMenu({ outlet: device.outlet, activeOnly: p.activeOnly !== false })),
  };
};

const seedMenu = asyncHandler(async (req, res) => {
  const p = payload(req);
  if ((await deviceFor(p))?.role !== 'owner') return refuse(res, 401, 'auth', 'Sign in as the owner first');
  await watchTill(res, 'menu_seed', p, () => deviceFor(p));
  const data = await menuService.seedOutlet(p.outlet || req.query.outlet || 'fatman', {
    force: Boolean(p.force || req.query.force === 'true'),
  });
  return rpcOk(res, { ok: true, ...data });
});

const upsertMenuItem = asyncHandler(async (req, res) => {
  const p = payload(req);
  const device = await deviceFor(p);
  if (device?.role !== 'owner' || !device.can('pos.deals.edit')) return refuse(res, 401, 'auth', 'Sign in as the owner first');
  await watchTill(res, 'menu_upsert', p, () => device);
  const item = await menuService.upsertItem(p.outlet || req.query.outlet || 'fatman', p);
  return rpcOk(res, { ok: true, item });
});

const ping = asyncHandler(async (req, res) => {
  const data = await authService.ping();
  return rpcOk(res, data);
});

const login = asyncHandler(async (req, res) => {
  const data = await authService.login(payload(req) || {});
  return rpcOk(res, data);
});

const sync = asyncHandler(async (req, res) => {
  const data = await syncService.sync(payload(req) || {});
  return rpcOk(res, data);
});

/*
 * What a call needs, for someone signed in with their own email (access/catalogue.js). A PIN sign-in
 * passes here and meets the role checks in the services, as before. Calls not listed are open to every
 * signed-in device, or check their own rights (pos_sync, record by record).
 */
const NEEDS = {
  pos_history: () => ['pos.today'],
  pos_today: () => ['pos.today'],
  pos_stock_rows: () => ['pos.stock'],
  pos_credit_unlock: () => ['counter.credit', 'pos.credit'],
  pos_credit_month: () => ['counter.credit', 'pos.credit'],
  pos_deals: () => ['pos.deals'],
  pos_deal_save: () => ['pos.deals.edit'],
  pos_deal_active: () => ['pos.deals.onoff'],
  pos_waiters: () => ['pos.settings'],
  pos_waiter_pin: () => ['pos.settings.waiters'],
  pos_kitchen_set: () => ['pos.settings.printer'],
  pos_gas_report: () => ['pos.gas'],
  pos_reviews: () => ['pos.reviews'],
  pos_set_pin: (p) => [p.role === 'credit' ? 'pos.credit.pin' : 'pos.settings.pins'],
};

/**
 * Supabase-compatible dispatcher:
 * POST /api/v1/rpc/:fn  with body { p: {...} }
 */
const rpcDispatch = asyncHandler(async (req, res) => {
  const fn = String(req.params.fn || '');
  const p = payload(req);

  if (NEEDS[fn] && p?.token) {
    const device = await deviceFor(p);
    if (device && !device.can(...NEEDS[fn](p))) return rpcOk(res, { ok: false, error: 'not_allowed' });
  }

  /* website orders and riders: checks its own rights */
  if (fn.startsWith('pos_dlv_')) return rpcOk(res, await dispatchService.rpc(fn.slice(8), p || {}));

  await watchTill(res, fn, p || {}, () => deviceFor(p));

  switch (fn) {
    case 'pos_ping':
      return rpcOk(res, await authService.ping());
    case 'pos_login':
      return rpcOk(res, await authService.login(p || {}));
    case 'pos_sign_in':
      return rpcOk(res, await authService.signIn(p || {}));
    case 'pos_sign_in_ways': // public: does this till still take the Counter and Waiter PINs?
      return rpcOk(res, await authService.signInWays(p || {}));
    case 'pos_owner_login':
      return rpcOk(res, await authService.ownerLogin(p || {}));
    case 'pos_sync':
      return rpcOk(res, await syncService.sync(p || {}));
    case 'pos_history':
      return rpcOk(res, await historyService.history(p || {}));
    case 'pos_today':
      return rpcOk(res, await historyService.today(p || {}));
    case 'pos_stock_rows':
      return rpcOk(res, await historyService.stockRows(p || {}));
    case 'pos_credit_unlock':
      return rpcOk(res, await authService.creditUnlock(p || {}));
    case 'pos_credit_month':
      return rpcOk(res, await historyService.creditMonth(p || {}));
    case 'pos_deals':
      return rpcOk(res, await dealsService.listDeals(p || {}));
    case 'pos_deal_save':
      return rpcOk(res, await dealsService.saveDeal(p || {}));
    case 'pos_deal_active':
      return rpcOk(res, await dealsService.setDealActive(p || {}));
    case 'pos_logout':
      return rpcOk(res, await authService.logoutDevice(p || {}));
    case 'pos_waiters':
      return rpcOk(res, await waitersService.listWaiters(p || {}));
    case 'pos_waiter_pin':
      return rpcOk(res, await waitersService.setWaiterPin(p || {}));
    case 'pos_order_no':
      return rpcOk(res, await waitersService.nextOrderNo(p || {}));
    case 'pos_kitchen_claim':
      return rpcOk(res, await kitchenService.claim(p || {}));
    case 'pos_kitchen_set':
      return rpcOk(res, await kitchenService.setKitchen(p || {}));
    case 'pos_gas_push':
      return rpcOk(res, await gasService.push(p || {}));
    case 'pos_gas_live':
      return rpcOk(res, await gasService.live(p || {}));
    case 'pos_gas_report':
      return rpcOk(res, await gasService.report(p || {}));
    case 'review_open': // public: the page behind the receipt's QR code
      return rpcOk(res, await reviewService.open(p || {}, callerIp(req)));
    case 'review_send': // public
      return rpcOk(res, await reviewService.send(p || {}, callerIp(req)));
    case 'pos_reviews':
      return rpcOk(res, await reviewService.list(p || {}));
    case 'pos_vendors': // vendors and their payments: each call checks its own right
      return rpcOk(res, await vendorService.list(p || {}));
    case 'pos_spending': // all the money going out, for the same page
      return rpcOk(res, await spendingService.list(p || {}));
    case 'pos_spending_entry':
      return rpcOk(res, await spendingService.entry(p || {}));
    case 'pos_vendor_history':
      return rpcOk(res, await vendorService.history(p || {}));
    case 'pos_vendor_due':
      return rpcOk(res, await vendorService.due(p || {}));
    case 'pos_vendor_save':
      return rpcOk(res, await vendorService.saveVendor(p || {}));
    case 'pos_vendor_remove':
      return rpcOk(res, await vendorService.removeVendor(p || {}));
    case 'pos_vendor_rate':
      return rpcOk(res, await vendorService.saveRate(p || {}));
    case 'pos_vendor_price':
      return rpcOk(res, await vendorService.priceDelivery(p || {}));
    case 'pos_vendor_pay':
      return rpcOk(res, await vendorService.savePayment(p || {}));
    case 'pos_vendor_pay_remove':
      return rpcOk(res, await vendorService.removePayment(p || {}));
    case 'pos_set_pin':
      return rpcOk(res, await authService.setPinFromOwner(p || {}));
    case 'pos_menu':
      return rpcOk(res, await tillMenu(p));
    default:
      return res.status(404).json({
        ok: false,
        error: 'unknown_rpc',
        message: `RPC not implemented yet: ${fn}`,
      });
  }
});

/* the bank slips' photos at day close */
const mayUpload = async (p) => {
  const device = await deviceFor(p);
  return Boolean(device) && device.role !== 'waiter' && device.can('counter.till.close', 'pos.days.close');
};

const uploadImage = asyncHandler(async (req, res) => {
  const p = payload(req) || {};
  if (!(await mayUpload(p))) return refuse(res, 401, 'auth', 'Sign in on the till first');
  const data = await uploadService.uploadImageDataUrl(p.image || p.dataUrl, {
    folder: p.folder || 'fatman/transfers',
  });
  return rpcOk(res, { ok: true, ...data });
});

const deleteImage = asyncHandler(async (req, res) => {
  const p = payload(req) || {};
  if (!(await mayUpload(p))) return refuse(res, 401, 'auth', 'Sign in on the till first');
  const data = await uploadService.deleteImage(p.publicId || p.url || p.image);
  return rpcOk(res, { ok: true, ...data });
});

/* a file when all is well, the till's usual { ok: false, error } when not */
const salesReport = asyncHandler(async (req, res) => {
  const out = await reportService.salesReport(payload(req) || {});
  if (!out.ok) return rpcOk(res, out);
  const p = payload(req);
  await tillDid(await deviceFor(p), { area: 'money', text: `Downloaded ${out.what}, ${p.from} to ${p.to} (${p.format === 'pdf' ? 'PDF' : 'Excel'})` });
  res.set({
    'Content-Type': out.type,
    'Content-Disposition': `attachment; filename="${out.name}"`,
    'Cache-Control': 'no-store',
  });
  return res.send(out.file);
});

module.exports = {
  ping,
  login,
  sync,
  getMenu,
  getCustomerMenu,
  seedMenu,
  upsertMenuItem,
  uploadImage,
  deleteImage,
  salesReport,
  rpcDispatch,
};
