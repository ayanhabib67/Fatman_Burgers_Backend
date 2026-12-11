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
 * POSTs JSON (or nothing) to a Foodpanda URL with our token. Renews the token once on 401.
 * Resolves { status, body } for any HTTP answer; throws MiddlewareError when it cannot ask.
 */
const call = async (url, payload) => {
  if (!allowedUrl(url)) throw new MiddlewareError(`refused callback URL: ${String(url).slice(0, 120)}`);
  const go = async (token) => {
    const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
    let body;
    if (payload !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(payload);
    }
    const res = await send(url, { headers, body });
    return { status: res.status, body: await readBody(res) };
  };
  let out = await go(await accessToken());
  if (out.status === 401) out = await go(await accessToken({ fresh: true }));
  return out;
};

const resetTokenCache = () => {
  cached = { token: '', until: 0 };
};

module.exports = { call, login, accessToken, allowedUrl, MiddlewareError, resetTokenCache };
