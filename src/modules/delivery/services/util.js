const crypto = require('crypto');

const TZ_MS = 5 * 60 * 60000; // Pakistan, no summer time
const CUTOFF_HOUR = 4; // the till's DAY_CUTOFF_HOUR: before 4 am counts as the day before
const TZ = 'Asia/Karachi';

const pad2 = (n) => String(n).padStart(2, '0');
const isoOf = (ms) => {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
};
/** The trading day and the clock, written the way the till writes them on an order. */
const stampNow = (ms = Date.now()) => ({
  iso: isoOf(ms + TZ_MS - CUTOFF_HOUR * 3600000),
  date: new Date(ms - CUTOFF_HOUR * 3600000).toLocaleDateString('en-US', { timeZone: TZ }),
  time: new Date(ms).toLocaleTimeString('en-US', { timeZone: TZ }).replace(/\u202f/g, ' '),
});
/** Minutes since midnight in Karachi. */
const clockMins = (ms = Date.now()) => Math.floor(((ms + TZ_MS) % 86400000) / 60000);

const clean = (v, max) =>
  String(v == null ? '' : v)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

/** 0300 1234567, 92300..., +92 300...: kept as 03001234567; '' when it is not a Pakistani mobile. */
const mobile = (raw) => {
  let n = String(raw || '').replace(/\D/g, '');
  if (n.startsWith('0092')) n = `0${n.slice(4)}`;
  else if (n.startsWith('92') && n.length === 12) n = `0${n.slice(2)}`;
  else if (n.length === 10 && n.startsWith('3')) n = `0${n}`;
  return /^03\d{9}$/.test(n) ? n : '';
};

const round2 = (n) => Math.round((n + 1e-8) * 100) / 100;

const ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ';
const newRef = () => `W-${Array.from(crypto.randomBytes(5), (b) => ALPHABET[b % ALPHABET.length]).join('')}`;

/** Tries per key in a window; the review page counts the same way. One process, so memory is enough. */
const limiter = (max, windowMs) => {
  const tries = new Map();
  return (key) => {
    const now = Date.now();
    if (tries.size > 5000) for (const [k, v] of tries) if (v.until < now) tries.delete(k);
    const t = tries.get(key);
    if (!t || t.until < now) {
      tries.set(key, { n: 1, until: now + windowMs });
      return false;
    }
    t.n += 1;
    return t.n > max;
  };
};

/** One line of the order's history. */
const entry = (what, by, why = '') => ({ at: new Date(), what, by: clean(by, 60), ...(why ? { why: clean(why, 160) } : {}) });
const push = (e) => ({ log: { $each: [e], $slice: -120 } });

module.exports = { stampNow, isoOf, clockMins, clean, mobile, round2, newRef, limiter, entry, push, TZ_MS };
