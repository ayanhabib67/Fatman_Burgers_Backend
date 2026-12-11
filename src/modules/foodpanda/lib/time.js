/* The till decides an order's trading day and its printed date/time on the device, in the shop's
   local time, with orders before the cutoff hour (4 am) counting as the previous day. Orders made
   on the server must land on the same day, whatever time zone the VPS runs in. */

const partsIn = (ms, timeZone) => {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const out = {};
  fmt.formatToParts(new Date(ms)).forEach((p) => {
    if (p.type !== 'literal') out[p.type] = p.value;
  });
  return out;
};

/** The trading day as YYYY-MM-DD (the till's isoNow()). */
const tradingIso = (ms, { timeZone, cutoffHour = 4 }) => {
  const p = partsIn(ms - cutoffHour * 3600000, timeZone);
  return `${p.year}-${p.month}-${p.day}`;
};

/** The till's legacy display fields: date (trading day, M/D/YYYY) and time (h:mm:ss AM). */
const tillDate = (ms, { timeZone, cutoffHour = 4 }) =>
  new Date(ms - cutoffHour * 3600000).toLocaleDateString('en-US', { timeZone });

const tillTime = (ms, { timeZone }) => new Date(ms).toLocaleTimeString('en-US', { timeZone });

/** h:mm AM in the shop's time, for notes on the kitchen slip. */
const shortClock = (iso, { timeZone }) => {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  return new Date(ms).toLocaleTimeString('en-US', { timeZone, hour: 'numeric', minute: '2-digit' });
};

module.exports = { tradingIso, tillDate, tillTime, shortClock };
