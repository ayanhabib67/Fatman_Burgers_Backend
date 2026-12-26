const mongoose = require('mongoose');
const MenuItem = require('../../pos/models/MenuItem');
const Record = require('../../pos/models/Record');
const WebMenuLink = require('../models/WebMenuLink');
const { ITEMS, EXTRAS, ALL, BY_KEY, MAX_EXTRA, MAX_QTY, MAX_LINES } = require('./webCatalogue');
const { stampNow, clean, round2 } = require('./util');

/* The till's TAX rates (public/till/config.js): on the food, never on the delivery fee. */
const TAX = { Cash: 15, Card: 8, Transfer: 15 };
/* How a website order can be paid. No online payment is connected, so the money is taken by a person. */
const METHODS = { delivery: ['Cash'], pickup: ['Cash', 'Card'] };
const MAX_MODS = 8; // extras on one item, all kinds together: what a kitchen slip and every till keep

/* the menu as the till has it now, with the website's links and what has run out today */
const loadMenu = async (outlet) => {
  const [items, links, outs] = await Promise.all([
    MenuItem.find({ outlet }).lean(),
    WebMenuLink.find({ outlet }).lean(),
    Record.find({ outlet, kind: 'outs', 'data.iso': stampNow().iso }).select('data').lean(),
  ]);
  const byId = new Map(items.map((m) => [String(m._id), m]));
  const link = new Map(links.map((l) => [l.key, byId.get(String(l.item)) || null]));
  const out = new Set(outs.filter((r) => String(r.data.deleted || '') !== 'true').map((r) => r.data.key));
  const byName = new Map(items.filter((m) => m.active !== false).map((m) => [`${m.category}|${m.name}`, m]));
  const gone = (c, n) => out.has(`${c}|${n}`) || !byName.has(`${c}|${n}`);
  const canSell = (m) => Boolean(m) && m.active !== false && !out.has(`${m.category}|${m.name}`);
  return { items, link, byName, gone, canSell };
};

/* what a deal holds with the customer's choice in it, or the reason it cannot be made */
const partsOf = (menu, def, deal, choice) => {
  const parts = [];
  let swapped = false;
  for (const p of deal.parts || []) {
    const may = [p.name, ...(p.alt || [])];
    let name = '';
    if (may.length > 1 && def.swap) {
      const want = menu.link.get(def.swap[choice]);
      if (!want || want.category !== p.category || !may.includes(want.name)) return { error: 'choice' };
      name = want.name;
      swapped = true;
      if (menu.gone(p.category, name)) return { error: 'choice_out' };
    } else {
      name = may.find((n) => !menu.gone(p.category, n)) || '';
      if (!name) return { error: 'out' };
    }
    parts.push({ c: p.category, n: name, q: Number(p.qty) || 1 });
  }
  if (def.swap && !swapped) return { error: 'choice' };
  return { parts };
};

/**
 * Prices a cart from the till's own menu. The website sends keys, choices and counts, never a price that counts.
 * Returns { lines, food, rate, tax } or { error, problems: [{ i, why }] }.
 */
const priceCart = async (outlet, cart, method) => {
  if (!Array.isArray(cart) || !cart.length) return { error: 'empty' };
  if (cart.length > MAX_LINES) return { error: 'too_many_lines' };
  const menu = await loadMenu(outlet);
  const lines = [];
  const problems = [];
  cart.forEach((raw, i) => {
    const no = (why) => problems.push({ i, why });
    const def = BY_KEY.get(String(raw?.key || ''));
    if (!def || def.key.startsWith('x:')) return no('unknown');
    const q = raw.q;
    if (!Number.isInteger(q) || q < 1 || q > MAX_QTY) return no('quantity');
    const m = menu.link.get(def.key);
    if (!menu.canSell(m)) return no('out');
    const line = { n: m.name, c: m.category, p: m.price, k: Number(m.cost) || 0, q, key: def.key };

    if (m.parts?.length) {
      const r = partsOf(menu, def, m, String(raw.choice || ''));
      if (r.error) return no(r.error);
      line.parts = r.parts;
      if (def.swap) line.choice = String(raw.choice);
      const costs = r.parts.map((p) => (Number(menu.byName.get(`${p.c}|${p.n}`)?.cost) || 0) * p.q);
      line.k = costs.reduce((a, b) => a + b, 0);
    } else if (raw.choice) return no('choice');

    const mods = [];
    for (const [id, n] of Object.entries(raw.extras && typeof raw.extras === 'object' ? raw.extras : {})) {
      if (!n) continue;
      const x = BY_KEY.get(`x:${id}`);
      if (!def.extras || !x || !Number.isInteger(n) || n < 0 || n > MAX_EXTRA) return no('extras');
      const xm = menu.link.get(x.key);
      if (!menu.canSell(xm)) return no('extra_out');
      for (let j = 0; j < n; j++) mods.push({ n: xm.name, p: xm.price, k: Number(xm.cost) || 0 });
    }
    if (mods.length > MAX_MODS) return no('extras');
    if (mods.length) {
      line.bp = line.p;
      line.bk = line.k;
      line.mods = mods;
      line.p += mods.reduce((s, x) => s + x.p, 0);
      line.k += mods.reduce((s, x) => s + x.k, 0);
    }
    const note = clean(raw.note, 80);
    if (note) line.note = note;
    lines.push(line);
    return undefined;
  });
  if (problems.length) return { error: 'items', problems };
  const food = lines.reduce((s, l) => s + l.p * l.q, 0);
  const rate = TAX[method] || 0;
  return { lines, food, rate, tax: round2((food * rate) / 100) };
};

/** Prices and what can be ordered now, by website key. No costs and no ids: anyone can read this. */
const publicMenu = async (outlet) => {
  const menu = await loadMenu(outlet);
  const out = {};
  for (const def of ALL) {
    const m = menu.link.get(def.key);
    const row = { p: m ? m.price : null, ok: menu.canSell(m) };
    if (row.ok && m.parts?.length) {
      const choices = def.swap ? Object.keys(def.swap).filter((c) => !partsOf(menu, def, m, c).error) : [];
      row.ok = def.swap ? choices.length > 0 : !partsOf(menu, def, m, '').error;
      if (def.swap) row.choices = choices;
    }
    out[def.key] = row;
  }
  return out;
};

/* ---- the owner's page: which POS item each website item is ---- */
const linkList = async (outlet) => {
  const menu = await loadMenu(outlet);
  return {
    items: ALL.map((d) => {
      const m = menu.link.get(d.key);
      return {
        key: d.key, label: d.label, extra: d.key.startsWith('x:'), item: m ? String(m._id) : '',
        state: !m ? 'unmapped' : m.active === false ? 'off' : menu.canSell(m) ? 'ok' : 'out',
      };
    }),
    pos: menu.items
      .map((m) => ({ id: String(m._id), c: m.category, n: m.name, p: m.price, active: m.active !== false }))
      .sort((a, b) => a.c.localeCompare(b.c) || a.n.localeCompare(b.n)),
  };
};

const setLink = async (outlet, key, id, by) => {
  if (!BY_KEY.has(String(key))) return { error: 'bad_value', message: 'The website has no such item' };
  if (!id) {
    await WebMenuLink.deleteOne({ outlet, key });
    return {};
  }
  const m = mongoose.isValidObjectId(id) ? await MenuItem.findOne({ _id: id, outlet }).lean() : null;
  if (!m) return { error: 'bad_value', message: 'That item is not on the POS menu' };
  await WebMenuLink.updateOne({ outlet, key }, { $set: { item: m._id, by: clean(by, 60) } }, { upsert: true });
  return {};
};

/** Links the items nobody linked yet to the POS items webCatalogue.js names. A link already made is left alone. */
const linkUsual = async (outlet, by) => {
  const [items, links] = await Promise.all([MenuItem.find({ outlet, active: true }).lean(), WebMenuLink.find({ outlet }).lean()]);
  const alive = new Set(items.map((m) => String(m._id)));
  const have = new Set(links.filter((l) => alive.has(String(l.item))).map((l) => l.key));
  const byName = new Map(items.map((m) => [`${m.category}|${m.name}`, m]));
  let made = 0;
  const left = [];
  for (const d of ALL) {
    if (have.has(d.key)) continue;
    const m = byName.get(`${d.pos.c}|${d.pos.n}`);
    if (!m) left.push(d.label);
    else {
      await setLink(outlet, d.key, String(m._id), by);
      made += 1;
    }
  }
  return { made, left };
};

module.exports = { TAX, METHODS, ITEMS, EXTRAS, priceCart, publicMenu, linkList, setLink, linkUsual };
