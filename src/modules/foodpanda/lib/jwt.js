const crypto = require('crypto');

/* Foodpanda signs every request it sends us with an HMAC JWT (HS512 in their docs) using the
   plugin secret that came with the credentials. Only HMAC algorithms are accepted: never "none",
   never an asymmetric alg a forged header could ask for. */
const HMAC_ALGS = { HS256: 'sha256', HS384: 'sha384', HS512: 'sha512' };

const b64urlToBuffer = (part) => {
  if (typeof part !== 'string' || !/^[A-Za-z0-9_-]*$/.test(part)) throw new Error('bad_encoding');
  return Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
};

const parseJson = (buf) => {
  const value = JSON.parse(buf.toString('utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('bad_json');
  return value;
};

/**
 * Verifies an HMAC-signed JWT. Returns { ok: true, payload } or { ok: false, error }.
 * exp / nbf are honoured when present, with a small clock leeway.
 */
const verifyHmacJwt = (token, secret, { now = Date.now(), leewaySec = 60 } = {}) => {
  if (!secret) return { ok: false, error: 'no_secret' };
  if (typeof token !== 'string' || token.length > 8192) return { ok: false, error: 'malformed' };
  const parts = token.split('.');
  if (parts.length !== 3) return { ok: false, error: 'malformed' };

  let header;
  let payload;
  let signature;
  try {
    header = parseJson(b64urlToBuffer(parts[0]));
    payload = parseJson(b64urlToBuffer(parts[1]));
    signature = b64urlToBuffer(parts[2]);
  } catch {
    return { ok: false, error: 'malformed' };
  }

  const alg = HMAC_ALGS[header.alg];
  if (!alg) return { ok: false, error: 'alg' };

  const expected = crypto.createHmac(alg, secret).update(`${parts[0]}.${parts[1]}`).digest();
  if (signature.length !== expected.length || !crypto.timingSafeEqual(signature, expected)) {
    return { ok: false, error: 'signature' };
  }

  const nowSec = Math.floor(now / 1000);
  if (payload.exp != null && (!Number.isFinite(Number(payload.exp)) || nowSec > Number(payload.exp) + leewaySec)) {
    return { ok: false, error: 'expired' };
  }
  if (payload.nbf != null && (!Number.isFinite(Number(payload.nbf)) || nowSec + leewaySec < Number(payload.nbf))) {
    return { ok: false, error: 'not_yet_valid' };
  }

  return { ok: true, payload };
};

const bearerToken = (header) => {
  const m = /^Bearer\s+(\S+)$/i.exec(String(header || '').trim());
  return m ? m[1] : '';
};

module.exports = { verifyHmacJwt, bearerToken };
