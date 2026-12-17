const config = require('../../../config');

/* Foodpanda names a store by its remoteId (the one in our URLs, e.g. POS123); this POS names it by
   outlet (e.g. fatman). FOODPANDA_OUTLETS pairs them; a bare name is both. */

const vendors = () => config.foodpanda.vendors || [];

/** The outlet a remoteId feeds, or null when Foodpanda calls with one we were not given. */
const outletFor = (remoteId) => {
  const want = String(remoteId || '').trim().toLowerCase();
  if (!want) return null;
  const hit = vendors().find((v) => String(v.remoteId).toLowerCase() === want);
  return hit ? hit.outlet : null;
};

/** The remoteId Foodpanda knows an outlet by (for the calls we make: open/close, order lists). */
const remoteIdFor = (outlet) => {
  const want = String(outlet || '').trim().toLowerCase();
  const hit = vendors().find((v) => v.outlet === want);
  return hit ? hit.remoteId : null;
};

const sameRemoteId = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

module.exports = { outletFor, remoteIdFor, sameRemoteId, vendors };
