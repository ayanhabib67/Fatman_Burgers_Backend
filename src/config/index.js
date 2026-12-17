require('dotenv').config();

const parsePorts = (raw, fallback) => {
  const list = String(raw || '')
    .split(',')
    .map((p) => Number(p.trim()))
    .filter((n) => Number.isFinite(n) && n > 0 && n < 65536);
  return list.length ? list : fallback;
};

const parseList = (raw, fallback = []) => {
  const list = String(raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length ? list : fallback;
};

const numberOr = (raw, fallback) => {
  if (raw == null || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
};

const config = {
  env: process.env.NODE_ENV || 'development',
  port: Number(process.env.PORT) || 5000,
  mongoUri: process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/fatman_burgers_pos',
  corsOrigin: process.env.CORS_ORIGIN || '*',
  defaultOutlet: process.env.DEFAULT_OUTLET || 'fatman',
  hrTokenSecret: process.env.HR_TOKEN_SECRET || 'fatman-hr-dev-secret-change-me',

  /**
   * Public URL the ZK device should reach (no trailing slash).
   * Example: http://api.yourdomain.com  OR  http://YOUR_VPS_IP:8088
   */
  admsPublicUrl: (process.env.ADMS_PUBLIC_URL || '').replace(/\/$/, ''),

  /** Extra ADMS listeners (ZK firmwares often use 8088 / 86). */
  admsExtraPorts: parsePorts(process.env.ADMS_EXTRA_PORTS, [8088, 86]),

  /** Set false on Hostinger ADMS-only production to stop LAN TCP pull noise. */
  zkPullEnabled: String(process.env.ZK_PULL_ENABLED || 'true').toLowerCase() !== 'false',

  /* Cloudinary — till day-close bank transfer slips (secret stays on the server). */
  cloudinaryCloudName: process.env.CLOUDINARY_CLOUD_NAME || '',
  cloudinaryApiKey: process.env.CLOUDINARY_API_KEY || '',
  cloudinaryApiSecret: process.env.CLOUDINARY_API_SECRET || '',

  /* Foodpanda (Delivery Hero POS middleware), Direct flow. Off unless FOODPANDA_ENABLED=true.
     Staging and production differ in API base, credentials and plugin secret. */
  foodpanda: {
    enabled: String(process.env.FOODPANDA_ENABLED || 'false').toLowerCase() === 'true',
    apiBase: (process.env.FOODPANDA_API_BASE || 'https://integration-middleware.stg.restaurant-partners.com').replace(/\/+$/, ''),
    username: process.env.FOODPANDA_USERNAME || '',
    password: process.env.FOODPANDA_PASSWORD || '',
    /* verifies the JWT Foodpanda sends with every request to us */
    pluginSecret: process.env.FOODPANDA_PLUGIN_SECRET || '',
    /* The remoteId(s) Foodpanda puts in our URLs, and the outlet on this POS each one feeds:
       "POS123:fatman" (Foodpanda chose the remoteId) or just "fatman" (remoteId = outlet name). */
    vendors: parseList(process.env.FOODPANDA_OUTLETS, ['fatman']).map((entry) => {
      const [remoteId, outlet] = entry.split(':').map((s) => s.trim());
      return { remoteId, outlet: (outlet || remoteId).toLowerCase() };
    }),
    /* the chain code Foodpanda gave us (for the store's open/close and the order lists) */
    chainCode: String(process.env.FOODPANDA_CHAIN_CODE || '').trim(),
    /* an order not answered by Foodpanda's expiry time is cancelled by them; drop it after this grace */
    expiryGraceMs: numberOr(process.env.FOODPANDA_EXPIRY_GRACE_SECONDS, 60) * 1000,
    /* empty = any IP (the JWT is still required) */
    allowedIps: parseList(process.env.FOODPANDA_ALLOWED_IPS),
    /* callback URLs in an order are only called on these hosts */
    callbackHosts: parseList(process.env.FOODPANDA_CALLBACK_HOSTS, ['restaurant-partners.com']).map((h) => h.toLowerCase()),
    autoAccept: String(process.env.FOODPANDA_AUTO_ACCEPT || 'false').toLowerCase() === 'true',
    prepMinutes: numberOr(process.env.FOODPANDA_PREP_MINUTES, 20),
    /* 'pos' prices lines at this POS's menu prices, like a cashier ringing it by hand; 'foodpanda' uses Foodpanda's */
    priceSource: String(process.env.FOODPANDA_PRICE_SOURCE || 'pos').toLowerCase() === 'foodpanda' ? 'foodpanda' : 'pos',
    /* same as the till's Cash rate, which a hand-rung Foodpanda order is priced at */
    taxRate: numberOr(process.env.FOODPANDA_TAX_RATE, 15),
    /* the till's DELIVERY_PKG: packaging cost added to COGS per item */
    packagingCost: numberOr(process.env.FOODPANDA_PACKAGING_COST, 15),
    accountName: process.env.FOODPANDA_ACCOUNT_NAME || 'Foodpanda',
    timeZone: process.env.FOODPANDA_TIME_ZONE || 'Asia/Karachi',
    /* the till's DAY_CUTOFF_HOUR: before this hour an order is the previous trading day's */
    dayCutoffHour: numberOr(process.env.FOODPANDA_DAY_CUTOFF_HOUR, 4),
  },
};

module.exports = config;
