/**
 * Put the Meat vendor in: on credit up to 5 lakh, with the reminder from 4 lakh (1 Jan 2027).
 * Run by hand, once; the server never does this by itself. Writes one posvendors document, and nothing at all
 * when a vendor called Meat is already there. What was owed before today is set on the page (Edit vendor).
 *
 *   node src/scripts/add-meat-vendor.js
 */
require('dotenv').config();
const mongoose = require('mongoose');
const config = require('../config');
const Vendor = require('../modules/pos/models/Vendor');

const BEEF_MINCE = 202;
const today = () => new Date(Date.now() + 5 * 3600000).toISOString().slice(0, 10);

(async () => {
  await mongoose.connect(config.mongoUri);
  console.log(`Database: ${mongoose.connection.name}`);
  await Vendor.init();
  const outlet = config.defaultOutlet;
  if (await Vendor.exists({ outlet, $or: [{ id: 'vendor-meat' }, { nameKey: 'meat', gone: false }, { items: BEEF_MINCE, limit: { $gt: 0 }, gone: false }] })) {
    console.log('A Meat vendor is there already (or was removed). Nothing changed.');
  } else {
    await Vendor.create({ outlet, id: 'vendor-meat', name: 'Meat', nameKey: 'meat', supplies: 'Beef mince', limit: 500000, warnAt: 400000, opening: 0, since: today(), items: [BEEF_MINCE] });
    console.log('Meat added: credit up to 500,000, reminder from 400,000, counted from today.');
  }
  await mongoose.disconnect();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
