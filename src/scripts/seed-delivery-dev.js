/**
 * DEVELOPMENT ONLY: made-up delivery settings and two test riders, so the whole journey can be tried on this computer.
 * The branch, the area and the fees are NOT Fatman's: the points are in the middle of nowhere on purpose. The real ones
 * are entered on the till, POS Admin > Delivery > Setup.
 *
 *   npm run seed-delivery-dev
 */
require('dotenv').config();
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const config = require('../config');
const { OUTLET, saveSetup } = require('../modules/delivery/services/setup.service');
const { linkUsual } = require('../modules/delivery/services/menu.service');
const Rider = require('../modules/delivery/models/Rider');

const run = async () => {
  const { hostname } = new URL(config.mongoUri);
  if (config.env === 'production' || !['localhost', '127.0.0.1', '[::1]'].includes(hostname)) {
    throw new Error('Refused: this only runs on a development computer with its own database');
  }
  await mongoose.connect(config.mongoUri);
  const saved = await saveSetup(OUTLET, {
    open: true,
    branch: { lat: 10.015, lng: 20.015 },
    area: [[10, 20], [9.998, 20.016], [10.002, 20.031], [10.02, 20.034], [10.031, 20.022], [10.028, 20.002]],
    radiusKm: 4,
    hours: { from: '00:00', to: '23:59' },
    phases: { p5: { on: true, fee: 150, min: 500 }, p6: { on: true, fee: 200, min: 500 } },
    phone: '0300 0000000',
  });
  if (saved.error) throw new Error(saved.message);
  console.log('Menu links:', await linkUsual(OUTLET, 'dev seed'));
  for (const [name, phone] of [['Test Rider One', '03000000001'], ['Test Rider Two', '03000000002']]) {
    await Rider.updateOne({ phone }, { $set: { outlet: OUTLET, name, active: true, pinHash: await bcrypt.hash('246813', 10) } }, { upsert: true });
    console.log(`Rider ${name}: ${phone}, PIN 246813`);
  }
  await mongoose.disconnect();
};

run().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
