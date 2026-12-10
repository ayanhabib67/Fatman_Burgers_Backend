const mongoose = require('mongoose');
const MenuItem = require('../models/MenuItem');
const { findActiveDevice } = require('./auth.service');
const { toTillShape } = require('./menu.service');
const uploadService = require('./upload.service');

/* Deals the owner makes on the till (10 Dec 2026). A deal is a menu item in the Deals category
   whose parts are other menu items; the till already sells it, sends its parts to the kitchen
   and the receipt, and costs it from them. Owner sign-in only. A deal is switched off, never
   deleted, so past orders keep making sense. Its name is fixed once made: the built-in deals
   are put back by name on every server start, so a renamed one would come back twice. */
const DEALS = 'Deals';
const MAX_PARTS = 8;
const MAX_QTY = 20;
const MAX_PRICE = 1000000;
/* The till sends a deal photo already made small (about 900 px, a few hundred KB) as a data URL. */
const PHOTO_FOLDER = 'fatman/deals';
const MAX_PHOTO_CHARS = 3 * 1024 * 1024;

/* best effort: a photo left behind costs a little storage, never a broken till */
const dropPhoto = (url) => {
  if (!url || !/\/fatman\/deals\//.test(url)) return;
  uploadService.deleteImage(url).catch((e) => console.warn('[deals] could not delete old photo:', e.message));
};

const ownerDevice = async (token) => {
  const device = await findActiveDevice(token);
  if (!device) return { error: 'auth' };
  if (device.role !== 'owner') return { error: 'owner_only' };
  return { device };
};

const cleanName = (v) => String(v || '').replace(/\s+/g, ' ').trim();

const listDeals = async (p = {}) => {
  const { device, error } = await ownerDevice(p.token);
  if (error) return { ok: false, error };
  const rows = await MenuItem.find({ outlet: device.outlet, category: DEALS })
    .sort({ active: -1, sortOrder: 1, name: 1 })
    .lean();
  return { ok: true, deals: rows.map(toTillShape) };
};

/* Checks the parts against what the menu sells today and works out the deal's cost from them. */
const checkParts = async (outlet, parts) => {
  if (!Array.isArray(parts) || !parts.length) return { error: 'no_items' };
  if (parts.length > MAX_PARTS) return { error: 'too_many_items' };

  const items = await MenuItem.find({ outlet, active: true, category: { $ne: DEALS } }).lean();
  const byKey = new Map();
  items.forEach((m) => {
    if (!Array.isArray(m.parts) || !m.parts.length) byKey.set(`${m.category}|${m.name}`, m);
  });

  const seen = new Set();
  const clean = [];
  let cost = 0;
  for (const raw of parts) {
    const category = cleanName(raw?.c ?? raw?.category);
    const name = cleanName(raw?.n ?? raw?.name);
    const qty = Math.floor(Number(raw?.q ?? raw?.qty));
    const item = byKey.get(`${category}|${name}`);
    if (!item) return { error: 'unknown_item', item: name };
    if (!(qty >= 1 && qty <= MAX_QTY)) return { error: 'bad_qty', item: name };
    if (seen.has(`${category}|${name}`)) return { error: 'duplicate_item', item: name };
    seen.add(`${category}|${name}`);

    const alt = [];
    for (const a of Array.isArray(raw?.alt) ? raw.alt : []) {
      const an = cleanName(a);
      if (!an || an === name || alt.includes(an)) continue;
      if (!byKey.has(`${category}|${an}`)) return { error: 'unknown_item', item: an };
      alt.push(an);
    }
    if (alt.length > MAX_PARTS) return { error: 'too_many_swaps', item: name };

    const part = { category, name, qty };
    if (alt.length) part.alt = alt;
    clean.push(part);
    cost += Number(item.cost || 0) * qty;
  }
  return { parts: clean, cost: Math.round(cost), firstImage: byKey.get(`${clean[0].category}|${clean[0].name}`).imageKey };
};

const saveDeal = async (p = {}) => {
  const { device, error } = await ownerDevice(p.token);
  if (error) return { ok: false, error };
  const outlet = device.outlet;

  const price = Number(p.price);
  if (!Number.isInteger(price) || price < 1 || price > MAX_PRICE) return { ok: false, error: 'bad_price' };

  const checked = await checkParts(outlet, p.parts);
  if (checked.error) return { ok: false, error: checked.error, item: checked.item };

  const imageKey = /^[a-z0-9-]{1,40}$/.test(String(p.imageKey || '')) ? String(p.imageKey) : checked.firstImage || 'food';
  const active = p.active !== false;
  const set = { price, cost: checked.cost, imageKey, active, parts: checked.parts };

  /* everything is checked before a photo goes up, so a refused deal leaves nothing on Cloudinary */
  let existing = null;
  let name = '';
  if (p.id) {
    if (!mongoose.isValidObjectId(p.id)) return { ok: false, error: 'not_found' };
    existing = await MenuItem.findOne({ _id: p.id, outlet, category: DEALS }).select('imageUrl').lean();
    if (!existing) return { ok: false, error: 'not_found' };
  } else {
    name = cleanName(p.name);
    if (name.length < 2 || name.length > 60) return { ok: false, error: 'bad_name' };
    if (await MenuItem.exists({ outlet, category: DEALS, name })) return { ok: false, error: 'name_taken' };
  }

  const photo = typeof p.photo === 'string' ? p.photo : '';
  let uploaded = '';
  if (photo) {
    if (photo.length > MAX_PHOTO_CHARS) return { ok: false, error: 'photo_too_big' };
    try {
      uploaded = (await uploadService.uploadImageDataUrl(photo, { folder: PHOTO_FOLDER })).url;
    } catch (e) {
      return { ok: false, error: 'photo_failed', message: e.message };
    }
    set.imageUrl = uploaded;
  } else if (p.dropPhoto === true) {
    set.imageUrl = '';
  }

  let doc;
  try {
    if (existing) {
      doc = await MenuItem.findOneAndUpdate({ _id: p.id, outlet, category: DEALS }, { $set: set }, { returnDocument: 'after' });
    } else {
      /* newest first: before every deal already on the menu */
      const first = await MenuItem.findOne({ outlet, category: DEALS }).sort({ sortOrder: 1 }).select('sortOrder').lean();
      const sortOrder = Math.min(Number(first?.sortOrder ?? 0), 0) - 10;
      doc = await MenuItem.create({ outlet, category: DEALS, name, sortOrder, ...set });
    }
  } catch (e) {
    if (uploaded) dropPhoto(uploaded);
    if (e && e.code === 11000) return { ok: false, error: 'name_taken' };
    throw e;
  }
  if (!doc) {
    if (uploaded) dropPhoto(uploaded);
    return { ok: false, error: 'not_found' };
  }
  /* the photo this deal no longer shows; no order points at it */
  if (existing && existing.imageUrl && set.imageUrl !== undefined && existing.imageUrl !== set.imageUrl) dropPhoto(existing.imageUrl);
  return { ok: true, deal: toTillShape(doc) };
};

const setDealActive = async (p = {}) => {
  const { device, error } = await ownerDevice(p.token);
  if (error) return { ok: false, error };
  if (!mongoose.isValidObjectId(p.id)) return { ok: false, error: 'not_found' };
  const doc = await MenuItem.findOneAndUpdate(
    { _id: p.id, outlet: device.outlet, category: DEALS },
    { $set: { active: p.active === true } },
    { returnDocument: 'after' }
  );
  if (!doc) return { ok: false, error: 'not_found' };
  return { ok: true, deal: toTillShape(doc) };
};

module.exports = { listDeals, saveDeal, setDealActive };
