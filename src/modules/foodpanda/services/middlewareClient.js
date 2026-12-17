const config = require('../../../config');

/* Calls into Foodpanda's Integration Middleware: POST /v2/login for an access token (valid ~30 min,
   cached and renewed early), then status updates on the callback URLs each order carries.
   Callback URLs come from the order payload, so they are only called on Foodpanda's own hosts
   with https: our bearer token never goes anywhere else. */

const TIMEOUT_MS = 10000;

let cached = { token: '', until: 0 };
let loggingIn = null;

class MiddlewareError extends Error {
  constructor(message, { status = 0, body = null, retryable = false } = {}) {
    super(message);
    this.name = 'MiddlewareError';
    this.status = status;
    this.body = body;
    this.retryable = retryable;
  }
}

const cfg = () => config.foodpanda;

const allowedUrl = (raw) => {
  let u;
  try {
    u = new URL(String(raw || ''));
  } catch {
    return false;
  }
  const host = u.hostname.toLowerCase();
  /* the automated tests stand in for Foodpanda on this machine; never outside NODE_ENV=test */
  if (config.env === 'test' && u.protocol === 'http:' && (host === '127.0.0.1' || host === 'localhost')) return true;
  if (u.protocol !== 'https:') return false;
  const apiHost = (() => {
    try {
      return new URL(cfg().apiBase).hostname.toLowerCase();
    } catch {
      return '';
    }
  })();
  if (host === apiHost) return true;
  return cfg().callbackHosts.some((h) => host === h || host.endsWith(`.${h}`));
};

const readBody = async (res) => {
  const text = await res.text().catch(() => '');
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { text: text.slice(0, 500) };
  }
};

const send = async (url, { method = 'POST', headers = {}, body } = {}) => {
  try {
    return await fetch(url, { method, headers, body, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err) {
    const why = err?.name === 'TimeoutError' || err?.name === 'AbortError' ? 'timed out' : err?.message || 'network error';
    throw new MiddlewareError(`Foodpanda unreachable: ${why}`, { retryable: true });
  }
};

const login = async () => {
  const { apiBase, username, password } = cfg();
  if (!username || !password) throw new MiddlewareError('FOODPANDA_USERNAME / FOODPANDA_PASSWORD not set');
  const form = new URLSearchParams({ username, password, grant_type: 'client_credentials' });
  const res = await send(`${apiBase}/v2/login`, {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: form.toString(),
  });
  const body = await readBody(res);
  if (!res.ok || !body?.access_token) {
    throw new MiddlewareError(`Foodpanda login failed (${res.status})`, {
      status: res.status,
      body,
      retryable: res.status >= 500 || res.status === 429,
    });
  }
  const life = Math.max(60, Number(body.expires_in) || 1800);
  cached = { token: body.access_token, until: Date.now() + (life - 120) * 1000 };
  return cached.token;
};

/** A login that is not kept: the UAT script's wrong-credentials check. Resolves { status, body }. */
const tryLogin = async ({ username, password, grantType = 'client_credentials' } = {}) => {
  const form = new URLSearchParams();
  if (username != null) form.set('username', username);
  if (password != null) form.set('password', password);
  if (grantType) form.set('grant_type', grantType);
  const res = await send(`${cfg().apiBase}/v2/login`, {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: form.toString(),
  });
  const body = await readBody(res);
  if (body && body.access_token) body.access_token = '(received, not shown)';
  return { status: res.status, body };
};

const accessToken = async ({ fresh = false } = {}) => {
  if (!fresh && cached.token && Date.now() < cached.until) return cached.token;
  if (!loggingIn) {
    loggingIn = login().finally(() => {
      loggingIn = null;
    });
  }
  return loggingIn;
};

/**
 * Sends JSON (or nothing) to a Foodpanda URL with our token: POST unless method says otherwise.
 * Renews the token once on 401. Resolves { status, body } for any HTTP answer; throws
 * MiddlewareError when it cannot ask. `token` replaces ours (only the UAT script's bad-token checks).
 */
const call = async (url, payload, { method = 'POST', token = null } = {}) => {
  if (!allowedUrl(url)) throw new MiddlewareError(`refused callback URL: ${String(url).slice(0, 120)}`);
  const go = async (bearer) => {
    const headers = { Authorization: `Bearer ${bearer}`, Accept: 'application/json' };
    let body;
    if (payload !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(payload);
    }
    const res = await send(url, { method, headers, body });
    return { status: res.status, body: await readBody(res) };
  };
  if (token) return go(token);
  let out = await go(await accessToken());
  if (out.status === 401) out = await go(await accessToken({ fresh: true }));
  return out;
};

/* ---- the chain endpoints (open/close the store, order lists, order details) ---- */

const chainUrl = (path, chainCode = cfg().chainCode) => {
  if (!chainCode) throw new MiddlewareError('FOODPANDA_CHAIN_CODE not set');
  return `${cfg().apiBase}/v2/chains/${encodeURIComponent(chainCode)}${path}`;
};

const availabilityUrl = (remoteId, chainCode) => chainUrl(`/remoteVendors/${encodeURIComponent(remoteId)}/availability`, chainCode);

/** Ids of the chain's accepted or cancelled orders in the past hours (1-24), for one remoteId. */
const orderIds = async ({ status, remoteId = null, hours = 24, chainCode } = {}) => {
  const q = new URLSearchParams({ status: String(status || '') });
  if (hours) q.set('pastNumberOfHours', String(hours));
  if (remoteId) q.set('vendorId', String(remoteId));
  const out = await call(`${chainUrl('/orders/ids', chainCode)}?${q.toString()}`, undefined, { method: 'GET' });
  /* the spec names the list orderIdentifiers; Foodpanda's test sheet shows orders */
  const list = out.body?.orderIdentifiers || out.body?.orders;
  return { ...out, ids: Array.isArray(list) ? list.map(String) : [] };
};

/** One order's details as Foodpanda holds them now (status: accepted / cancelled). */
const orderDetails = (orderId, { chainCode } = {}) =>
  call(chainUrl(`/orders/${encodeURIComponent(orderId)}`, chainCode), undefined, { method: 'GET' });

const resetTokenCache = () => {
  cached = { token: '', until: 0 };
};

module.exports = {
  call,
  login,
  tryLogin,
  accessToken,
  allowedUrl,
  chainUrl,
  availabilityUrl,
  orderIds,
  orderDetails,
  MiddlewareError,
  resetTokenCache,
};
