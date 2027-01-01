const GasMinute = require('../models/GasMinute');
const { findActiveDevice } = require('./auth.service');
const { getSetting, setSetting } = require('./settings.service');

/* Gas on the scale (11 Dec 2026).
   The cylinders stand on a scale wired to a till. The till sends one row a minute (GasMinute) and,
   every few seconds, the live weight. From the minutes this works out how much gas was used, when it
   was burning and when it was off.

   How usage is counted. The scale shows 0.1 kg steps and wobbles by a step, so a fall is counted only
   when the weight goes below the lowest weight seen so far (the "floor"); going back up a step is
   ignored. A big rise is a cylinder put on (or refilled) and a big, fast fall is a cylinder taken off:
   neither is gas used. While the gas burns the weight keeps stepping down, so a step down in the last
   few minutes means it is on, and a long stretch with no step means it is off. */

const MIN = 60 * 1000;
const TZ_MS = 5 * 60 * MIN; // Asia/Karachi, no daylight saving
const DAY_CUTOFF_HOUR = 4; // the till's business day runs 04:00 to 04:00, as orders do

const STEP = 0.05; // the scale reads in 0.1 kg; anything under half a step is noise
const ADD_KG = 2; // a rise this big is a cylinder put on or refilled
const DROP_KG = 1; // a fall this big...
const MAX_BURN_KG_H = 8; // ...faster than gas can burn is a cylinder taken off
const LINK_MIN = 25; // steps down closer than this belong to one burning spell
const LEAD_MIN = 15; // at most this long before its first step a spell is said to have started
const MIN_ON_KG = 0.2; // a spell that used less than this is the scale drifting, not cooking
const BRIDGE_MIN = 3; // minutes with no reading up to this are bridged
const RISE_KG = 0.3; // a weight this much above the floor ...
const REBASE_MIN = 20; // ... for this long is the new floor: something was left on the scale
const OFF_BREAK_MIN = 20; // an off spell between two burning spells is listed when at least this long

const liveKey = (outlet) => `gas:${outlet}`;
const fin = (v) => (v === null || v === undefined || v === '' ? NaN : Number(v));
const r1 = (v) => Math.round(v * 10) / 10;
const r3 = (v) => Math.round(v * 1000) / 1000;

/* ---------- days ---------- */

const ymdOf = (ms) => {
  const d = new Date(ms + TZ_MS - DAY_CUTOFF_HOUR * 60 * MIN);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
};
const dayStart = (ymd) => {
  const [y, m, d] = ymd.split('-').map(Number);
  return Date.UTC(y, m - 1, d, DAY_CUTOFF_HOUR) - TZ_MS;
};
const addDays = (ymd, n) => ymdOf(dayStart(ymd) + n * 24 * 60 * MIN + 60 * MIN);
const validYmd = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !Number.isNaN(dayStart(String(s)));

/* ---------- analysis ---------- */

/* median of the readings within two minutes either side: a pot put down for a moment is not a fall */
const smooth = (pts) =>
  pts.map((p, i) => {
    const win = [p.w];
    for (let j = i - 1; j >= 0 && p.t - pts[j].t <= 2 * MIN; j -= 1) win.push(pts[j].w);
    for (let j = i + 1; j < pts.length && pts[j].t - p.t <= 2 * MIN; j += 1) win.push(pts[j].w);
    win.sort((a, b) => a - b);
    return { t: p.t, w: win[(win.length - 1) >> 1] };
  });

/* walks the weights: steps of gas used, and cylinders put on or taken off */
const walk = (sm) => {
  const steps = [];
  const events = [];
  if (!sm.length) return { steps, events };
  let floor = sm[0].w;
  let prev = sm[0];
  const event = (t, kind, kg) => {
    const last = events[events.length - 1];
    /* one cylinder lifted over two or three minutes is one event */
    if (last && last.kind === kind && t - last.t <= 5 * MIN) last.kg = r1(last.kg + kg);
    else events.push({ t, kind, kg: r1(kg) });
  };
  let high = null; /* {since, lo}: the weight has stayed above the floor since then */
  for (let i = 1; i < sm.length; i += 1) {
    const cur = sm[i];
    const gapMin = Math.max(1, (cur.t - prev.t) / MIN);
    const fall = prev.w - cur.w;
    if (cur.w < floor + RISE_KG || cur.w >= floor + ADD_KG) high = null;
    if (cur.w >= floor + ADD_KG) {
      event(cur.t, 'added', cur.w - floor);
      floor = cur.w;
    } else if (fall >= DROP_KG && (fall / gapMin) * 60 > MAX_BURN_KG_H) {
      event(cur.t, 'removed', fall);
      floor = cur.w;
      high = null;
    } else if (gapMin > BRIDGE_MIN + 1 && cur.w > floor) {
      /* heavier after the till was shut, by less than a cylinder: something was put on the scale
         meanwhile. Count from what the scale says now. */
      floor = cur.w;
      high = null;
    } else if (cur.w >= floor + RISE_KG) {
      /* heavier for a while: a pot or a bag left on the scale. After REBASE_MIN it is the new floor. */
      if (!high) high = { since: cur.t, lo: cur.w };
      else high.lo = Math.min(high.lo, cur.w);
      if (cur.t - high.since >= REBASE_MIN * MIN) {
        floor = high.lo;
        high = null;
      }
    } else if (cur.w < floor - STEP) {
      const kg = floor - cur.w;
      if (gapMin <= BRIDGE_MIN + 1) steps.push({ t: cur.t, kg });
      else {
        /* the scale was not being read (the till was shut): the gas went somewhere in the gap */
        const k = Math.round(gapMin);
        for (let m = 1; m <= k; m += 1) steps.push({ t: prev.t + m * MIN, kg: kg / k, gap: true });
      }
      floor = cur.w;
    }
    prev = cur;
  }
  return { steps, events };
};

/* burning spells: steps down that follow one another closely */
const spells = (steps) => {
  const seen = steps.filter((s) => !s.gap);
  const out = [];
  let cur = null;
  for (const s of seen) {
    if (cur && s.t - cur.last <= LINK_MIN * MIN) {
      cur.last = s.t;
      cur.kg += s.kg;
      cur.n += 1;
      if (cur.n === 2) cur.second = s.t;
    } else {
      if (cur) out.push(cur);
      cur = { first: s.t, last: s.t, second: null, kg: s.kg, n: 1 };
    }
  }
  if (cur) out.push(cur);
  return out
    .filter((c) => c.kg >= MIN_ON_KG - 1e-9)
    .map((c) => {
      /* the gas was lit a little before the first step showed: about one step's time */
      const lead = Math.min(LEAD_MIN * MIN, c.second ? c.second - c.first : LEAD_MIN * MIN);
      return { from: c.first - lead, to: c.last, kg: c.kg };
    });
};

/* the whole analysis of a run of minutes */
const analyse = (rows) => {
  const pts = rows
    .map((r) => ({ t: new Date(r.t).getTime(), w: Number(r.w) }))
    .filter((p) => Number.isFinite(p.t) && Number.isFinite(p.w))
    .sort((a, b) => a.t - b.t);
  const sm = smooth(pts);
  const { steps, events } = walk(sm);
  return { pts, sm, steps, events, spells: spells(steps) };
};

/* minute by minute: on, off, or no reading (the scale was not being read) */
const stateAt = (a, from, to) => {
  const n = Math.max(0, Math.round((to - from) / MIN));
  const st = new Array(n).fill('none');
  /* a reading covers its own minute and the few after it */
  for (const p of a.pts) {
    const i0 = Math.floor((p.t - from) / MIN);
    for (let i = Math.max(0, i0); i <= i0 + BRIDGE_MIN && i < n; i += 1) st[i] = 'off';
  }
  for (const s of a.spells) {
    const i0 = Math.max(0, Math.floor((s.from - from) / MIN));
    const i1 = Math.min(n - 1, Math.floor((s.to - from) / MIN));
    for (let i = i0; i <= i1; i += 1) st[i] = 'on';
  }
  return st;
};

const segmentsOf = (st, from) => {
  const out = [];
  for (let i = 0; i < st.length; i += 1) {
    const last = out[out.length - 1];
    if (last && last.s === st[i]) last.to = from + (i + 1) * MIN;
    else out.push({ s: st[i], from: from + i * MIN, to: from + (i + 1) * MIN });
  }
  return out;
};

const summariseDay = (a, ymd, now) => {
  const from = dayStart(ymd);
  const to = Math.min(from + 24 * 60 * MIN, Math.ceil(now / MIN) * MIN);
  const full = from + 24 * 60 * MIN;
  const inDay = (t) => t >= from && t < full;
  const st = to > from ? stateAt(a, from, to) : [];
  const segs = segmentsOf(st, from);
  const hours = Array.from({ length: 24 }, (_, h) => ({ h: (DAY_CUTOFF_HOUR + h) % 24, kg: 0, on: 0 }));
  let used = 0;
  for (const s of a.steps) {
    if (!inDay(s.t)) continue;
    used += s.kg;
    hours[Math.floor((s.t - from) / (60 * MIN))].kg += s.kg;
  }
  st.forEach((s, i) => {
    if (s === 'on') hours[Math.floor(i / 60)].on += 1;
  });
  const sp = a.spells.filter((s) => s.to >= from && s.from < full);
  const firstOn = sp.length ? Math.max(from, sp[0].from) : null;
  const lastSpell = sp[sp.length - 1];
  /* still burning: the last step down was only a few minutes ago */
  const burningNow = !!lastSpell && now - lastSpell.to <= LINK_MIN * MIN && now < full;
  const lastOff = lastSpell && !burningNow ? Math.min(full, lastSpell.to) : null;
  const breaks = [];
  if (firstOn != null) {
    const until = lastOff || to;
    for (const g of segs) {
      if (g.s === 'off' && g.from > firstOn && g.to < until && g.to - g.from >= OFF_BREAK_MIN * MIN) {
        breaks.push({ from: g.from, to: g.to });
      }
    }
  }
  const dayPts = a.sm.filter((p) => inDay(p.t));
  return {
    date: ymd,
    from,
    to: full,
    usedKg: r1(used),
    burnMin: st.filter((s) => s === 'on').length,
    seenMin: st.filter((s) => s !== 'none').length,
    firstOn,
    lastOff,
    burningNow,
    breaks,
    segments: segs,
    hours: hours.map((h) => ({ h: h.h, kg: r3(h.kg), on: h.on })),
    events: a.events.filter((e) => inDay(e.t)),
    startW: dayPts.length ? dayPts[0].w : null,
    endW: dayPts.length ? dayPts[dayPts.length - 1].w : null,
  };
};

const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[(s.length - 1) >> 1];
};

/* ---------- RPCs ---------- */

/* the till that has the scale sends finished minutes and the live weight */
const push = async (p = {}) => {
  const device = await findActiveDevice(p.token);
  if (!device) return { ok: false, error: 'auth' };
  if (device.role === 'waiter') return { ok: false, error: 'not_for_waiters' };
  const { outlet } = device;
  const now = Date.now();
  const by = String(device.staffName || device.label || '').slice(0, 60);
  const ops = [];
  for (const r of (Array.isArray(p.minutes) ? p.minutes : []).slice(0, 2000)) {
    const t = Math.floor(fin(r && r.t) / MIN) * MIN;
    const w = fin(r && r.w);
    if (!Number.isFinite(t) || t > now + 2 * MIN || t < now - 60 * 24 * 60 * MIN) continue;
    if (!Number.isFinite(w) || w < -100 || w > 5000) continue;
    const lo = Number.isFinite(fin(r.lo)) ? r3(fin(r.lo)) : w;
    const hi = Number.isFinite(fin(r.hi)) ? r3(fin(r.hi)) : w;
    const n = Math.max(0, Math.min(100000, Math.round(fin(r.n) || 0)));
    const stv = Number.isFinite(fin(r.st)) ? Math.max(0, Math.min(1, fin(r.st))) : 1;
    ops.push({
      updateOne: {
        filter: { outlet, t: new Date(t) },
        update: { $set: { w: r3(w), lo, hi, n, st: stv, by } },
        upsert: true,
      },
    });
  }
  if (ops.length) await GasMinute.bulkWrite(ops, { ordered: false });
  const lw = fin(p.live && p.live.w);
  if (Number.isFinite(lw) && lw > -100 && lw < 5000) {
    await setSetting(liveKey(outlet), { w: r3(lw), st: p.live.st !== false, at: now, by });
  }
  return { ok: true, saved: ops.length };
};

/* the live weight for a device without the scale, and whether the gas is burning */
const live = async (p = {}) => {
  const device = await findActiveDevice(p.token);
  if (!device) return { ok: false, error: 'auth' };
  const { outlet } = device;
  const now = Date.now();
  const v = await getSetting(liveKey(outlet));
  const rows = await GasMinute.find({ outlet, t: { $gte: new Date(now - 90 * MIN) } })
    .sort({ t: 1 })
    .select('t w -_id')
    .lean();
  const a = analyse(rows);
  const lastSpell = a.spells[a.spells.length - 1];
  return {
    ok: true,
    now,
    live: v ? { w: v.w, st: v.st !== false, at: v.at, by: v.by || '' } : null,
    burning: !!lastSpell && now - lastSpell.to <= LINK_MIN * MIN,
  };
};

/* the owner's gas page: one day in detail, the last weeks day by day, and the usual pattern */
const report = async (p = {}) => {
  const device = await findActiveDevice(p.token);
  if (!device) return { ok: false, error: 'auth' };
  if (device.role !== 'owner') return { ok: false, error: 'owner_only' };
  const { outlet } = device;
  const now = Date.now();
  const today = ymdOf(now);
  let day = validYmd(p.day) ? String(p.day) : today;
  if (day > today) day = today;
  const nDays = Math.max(7, Math.min(60, Math.round(fin(p.days) || 30)));
  const firstDay = [addDays(today, -(nDays - 1)), day].sort()[0];
  /* an hour before the first day, so its first minutes have something to compare with */
  const rows = await GasMinute.find({ outlet, t: { $gte: new Date(dayStart(firstDay) - 60 * MIN) } })
    .sort({ t: 1 })
    .select('t w -_id')
    .lean();
  const a = analyse(rows);

  const days = [];
  for (let d = addDays(today, -(nDays - 1)); d <= today; d = addDays(d, 1)) {
    const s = summariseDay(a, d, now);
    days.push({ date: d, usedKg: s.usedKg, burnMin: s.burnMin, seenMin: s.seenMin, firstOn: s.firstOn, lastOff: s.lastOff });
  }
  const detail = summariseDay(a, day, now);

  /* the usual day: from the finished days (not today) that had the gas on */
  const done = days.filter((d) => d.date < today && d.burnMin > 0);
  const recent = done.slice(-14);
  const minsAfterStart = (t, d) => Math.round((t - dayStart(d)) / MIN);
  const hourOn = Array.from({ length: 24 }, (_, i) => ({ h: (DAY_CUTOFF_HOUR + i) % 24, share: 0 }));
  for (const d of recent) {
    const s = summariseDay(a, d.date, now);
    s.hours.forEach((h, i) => {
      if (h.on >= 10) hourOn[i].share += 1;
    });
  }
  hourOn.forEach((h) => {
    h.share = recent.length ? Math.round((h.share / recent.length) * 100) / 100 : 0;
  });
  const withData = days.filter((d) => d.date < today && d.seenMin >= 6 * 60);
  const usedDays = withData.map((d) => d.usedKg);
  const burnH = withData.reduce((s, d) => s + d.burnMin, 0) / 60;
  const usual = {
    days: recent.length,
    onAfter: median(recent.filter((d) => d.firstOn != null).map((d) => minsAfterStart(d.firstOn, d.date))),
    offAfter: median(recent.filter((d) => d.lastOff != null).map((d) => minsAfterStart(d.lastOff, d.date))),
    avgKgDay: usedDays.length ? r1(usedDays.reduce((s, x) => s + x, 0) / usedDays.length) : null,
    kgPerBurnHour: burnH > 0.5 ? r1(usedDays.reduce((s, x) => s + x, 0) / burnH) : null,
    hourOn,
  };

  const v = await getSetting(liveKey(outlet));
  const lastSpell = a.spells[a.spells.length - 1];
  return {
    ok: true,
    now,
    today,
    cutoffHour: DAY_CUTOFF_HOUR,
    tzOffsetMin: TZ_MS / MIN,
    live: v ? { w: v.w, st: v.st !== false, at: v.at, by: v.by || '' } : null,
    burning: !!lastSpell && now - lastSpell.to <= LINK_MIN * MIN,
    day: detail,
    days,
    usual,
  };
};

/** Each day's use between two days, for the Gas report (report.service). */
const daily = async (outlet, from, to) => {
  const now = Date.now();
  const rows = await GasMinute.find({ outlet, t: { $gte: new Date(dayStart(from) - 60 * MIN), $lt: new Date(dayStart(addDays(to, 1))) } })
    .sort({ t: 1 })
    .select('t w -_id')
    .lean();
  const a = analyse(rows);
  const days = [];
  for (let d = from; d <= to; d = addDays(d, 1)) days.push(summariseDay(a, d, now));
  return days;
};

module.exports = { push, live, report, daily, _test: { analyse, summariseDay, dayStart, ymdOf, addDays } };
