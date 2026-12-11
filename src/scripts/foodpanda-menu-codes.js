/* Prints the POS menu as CSV for Foodpanda's product mapping: remoteCode is the POS menu item id,
   which is what an order's product.remoteCode must carry to land on the right till item.
   Read-only. Usage: node src/scripts/foodpanda-menu-codes.js [outlet] > foodpanda-menu.csv
   It reads whichever database MONGODB_URI in .env points at. */
require('dotenv').config();
const mongoose = require('mongoose');
const config = require('../config');
const MenuItem = require('../modules/pos/models/MenuItem');

const csv = (v) => {
  const s = String(v == null ? '' : v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

(async () => {
  const outlet = String(process.argv[2] || config.defaultOutlet).toLowerCase();
  await mongoose.connect(config.mongoUri);
  const rows = await MenuItem.find({ outlet }).sort({ sortOrder: 1, category: 1, name: 1 }).lean();
  process.stdout.write('remoteCode,category,name,price,active\n');
  rows.forEach((r) => {
    process.stdout.write([r._id, r.category, r.name, r.price, r.active !== false].map(csv).join(',') + '\n');
  });
  await mongoose.disconnect();
})().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
