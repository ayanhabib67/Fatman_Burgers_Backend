/*
 * The stock register on the server (1 Jan 2027): the same sums the till does for its own (stock.js and orderUses in
 * app.js), so the Inventory report and the Inventory page agree. A count sets the balance; what it was off by is the gap.
 * Change one and the other has to follow.
 */
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const IMPORT_ID_MIN = 1e14; // an imported order's id is not the time it was rung
const TZ_MS = 5 * 3600000;
const CUTOFF_HOUR = 4;
const ADDONS = 'Add-ons';

const orderMs = (o) => {
  if (o.id < IMPORT_ID_MIN) return num(o.id);
  const day = Date.parse(`${o.iso}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(o.iso || '') || Number.isNaN(day)) return num(o.u);
  const t = /^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?$/i.exec(String(o.time || '').trim());
  let h = CUTOFF_HOUR;
  let min = 0;
  if (t && +t[2] < 60 && (!t[3] || +t[3] < 60) && (t[4] ? +t[1] >= 1 && +t[1] <= 12 : +t[1] < 24)) {
    h = +t[1];
    min = +t[2];
    if (t[4]) h = (h % 12) + (t[4].toUpperCase() === 'PM' ? 12 : 0);
  }
  return day + ((h < CUTOFF_HOUR ? 24 : 0) + h) * 3600000 + min * 60000 - TZ_MS;
};

/* what one order took off the shelf: fn(stock item, how much), once per recipe line */
const orderUses = (o, recipes, fn) => {
  for (const line of o.items || []) {
    if (line.cancel) continue; // the original order already drew the stock
    const made = [[recipes.get(`${line.c}|${line.n}`), 1]];
    for (const p of line.parts || []) made.push([recipes.get(`${p.c}|${p.n}`), num(p.q) || 1]);
    for (const m of line.mods || []) made.push([recipes.get(`${ADDONS}|${m.n}`), 1]);
    for (const [r, times] of made) for (const l of r?.lines || []) fn(num(l.s), num(l.q) * times * num(line.q));
  }
};

const register = ({ items, recipes, moves, ins, orders, start, from, to }) => {
  const book = new Map(recipes.filter((r) => !r.deleted).map((r) => [r.id, r]));
  const by = new Map();
  const add = (s, ev) => {
    if (!by.has(s)) by.set(s, []);
    by.get(s).push(ev);
  };
  for (const e of ins) if (num(e.q) > 0) add(num(e.s), { t: num(e.id), d: e.iso, k: 'in', q: num(e.q), v: num(e.amount), r: e });
  for (const m of moves) add(num(m.s), { t: num(m.id), d: m.iso, k: m.kind, q: m.kind === 'count' || m.kind === 'in' ? num(m.q) : Math.abs(num(m.q)), v: 0, r: m });
  for (const o of orders) {
    const t = orderMs(o);
    orderUses(o, book, (s, q) => add(s, { t, d: o.iso, k: 'sale', q }));
  }

  return items.map((item) => {
    const st = { bal: null, counted: false, stale: false };
    const x = { item, open: null, inn: 0, paid: 0, sale: 0, use: 0, waste: 0, gap: null };
    let opened = false;
    const openNow = () => {
      x.open = st.bal;
      x.openEst = !st.counted;
      x.stale = st.stale;
    };
    for (const ev of (by.get(num(item.id)) || []).sort((a, b) => a.t - b.t)) {
      if (ev.d > to) continue;
      if (ev.d >= from && !opened) {
        opened = true;
        openNow();
      }
      /* the first count of an item nothing was known of: it opened with that count and what had gone out by then */
      if (ev.k === 'count' && st.bal == null && ev.d >= from) {
        x.open = ev.q + x.sale + x.use + x.waste;
        x.openEst = x.open !== ev.q;
      }
      let gap = null;
      if (ev.k === 'count') {
        if (st.counted) gap = ev.q - st.bal;
        else if (ev.r.exp != null) gap = ev.q - num(ev.r.exp);
        st.bal = ev.q;
        st.counted = true;
        st.stale = ev.d < start;
      } else if (ev.k === 'in') st.bal = (st.bal == null ? 0 : st.bal) + ev.q;
      else if (st.bal != null) st.bal -= ev.q;
      if (ev.d < from) continue;
      if (ev.k === 'in') {
        x.inn += ev.q;
        x.paid += ev.v;
      } else if (ev.k === 'count') {
        if (gap != null) x.gap = (x.gap || 0) + gap;
      } else if (ev.k in x) x[ev.k] += ev.q;
    }
    if (!opened) openNow();
    x.close = st.bal;
    if (x.stale) x.open = null; // counted too long ago: what moved in between is not known
    if (st.stale) x.close = null;
    if (!st.counted && x.close < 0) x.close = null;
    if (x.openEst && x.open < 0) x.open = null;
    return x;
  });
};

module.exports = { register, orderMs };
